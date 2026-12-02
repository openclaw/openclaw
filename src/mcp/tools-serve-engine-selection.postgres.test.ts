import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = createTempDirTracker();
const DSN_ENV = "OPENCLAW_TEST_TOOLS_SERVE_DSN";
const prefix = `tools_serve_${process.pid}_${Date.now().toString(36)}`;
// An allowlist makes the agent a Template consent candidate, which reads shared state.
const ALLOWED = ["memory_search", "memory_get", "automations"];

afterAll(async () => {
  tempDirs.cleanup();
  if (!connection) {
    return;
  }
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  try {
    const { rows } = await client.query<{ nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE $1",
      [`${prefix}%`],
    );
    for (const { nspname } of rows) {
      await client.query(`DROP SCHEMA IF EXISTS "${nspname.replaceAll('"', '""')}" CASCADE`);
    }
  } finally {
    await client.end();
  }
});

function writeState(engine: "postgres" | "sqlite") {
  const root = tempDirs.make(`tools-serve-${engine}-`);
  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...(engine === "postgres"
        ? {
            database: {
              engine: "postgres",
              postgres: {
                connection: { source: "env", provider: "default", id: DSN_ENV },
                schemaPrefix: prefix,
              },
            },
          }
        : {}),
      agents: {
        defaults: { workspace: path.join(root, "workspace") },
        entries: { scoped: { tools: { allow: ALLOWED } } },
      },
    }),
  );
  return {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_DISABLE_BONJOUR: "1",
    ...(engine === "postgres" ? { [DSN_ENV]: connection } : {}),
  };
}

function runNode(
  argv: string[],
  env: NodeJS.ProcessEnv,
  input?: (child: ReturnType<typeof spawn>) => void,
) {
  const child = spawn(process.execPath, argv, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  input?.(child);
  return { child, stderr: () => stderr };
}

async function bootstrapPostgresState(env: NodeJS.ProcessEnv) {
  const url = resolveRuntimeWorkerUrl({
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "tools-serve-engine-selection.postgres.test-support",
    distWorkerPath: "mcp/tools-serve-engine-selection.postgres.test-support.js",
  });
  const { child, stderr } = runNode(resolveRuntimeWorkerArgv(url), env);
  child.stdin?.end();
  const [code] = await once(child, "exit");
  expect(code, stderr()).toBe(0);
}

/** Spawn the serve as the acpx bridge hands it to an ACP agent, then list its tools. */
async function listServeTools(
  entry: "pluginToolsServe" | "openclawToolsServe",
  env: NodeJS.ProcessEnv,
) {
  const argv = [
    ...resolveRuntimeWorkerArgv(resolveRuntimeProcessEntrypointUrl(entry)),
    "--openclaw-agent-id",
    "scoped",
  ];
  const { child, stderr } = runNode(argv, {
    ...env,
    OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY: "agent:scoped:main",
  });
  const send = (message: object) =>
    child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const tools = await new Promise<string[] | undefined>((resolve) => {
    child.once("exit", () => resolve(undefined));
    readline.createInterface({ input: child.stdout! }).on("line", (line) => {
      const message = JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } };
      if (message.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list", params: {} });
      } else if (message.id === 2) {
        resolve((message.result?.tools ?? []).map((tool) => tool.name).toSorted());
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "acp-agent", version: "1" },
      },
    });
  });
  child.kill("SIGTERM");
  return { tools, stderr: stderr() };
}

describe.skipIf(!connection)("tool MCP serves select the configured database engine", () => {
  // Source runs cannot load bundled plugins natively, so the SQLite control defines the
  // plugin tool list; the built-in automations tool needs no plugin.
  it.each(["pluginToolsServe", "openclawToolsServe"] as const)(
    "%s serves an allowlisted agent the same tools from PostgreSQL as from SQLite",
    async (entry) => {
      const sqlite = await listServeTools(entry, writeState("sqlite"));
      expect(sqlite.tools, sqlite.stderr).toBeDefined();
      if (entry === "openclawToolsServe") {
        expect(sqlite.tools).toEqual(["automations"]);
      }
      const env = writeState("postgres");
      await bootstrapPostgresState(env);
      const postgres = await listServeTools(entry, env);
      expect(postgres.tools, postgres.stderr).toEqual(sqlite.tools);
      expect(postgres.stderr).not.toContain("health-state write failed");
    },
    180_000,
  );
});
