import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { activateSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { setupSecretsRuntimeSnapshotTestHooks } from "../secrets/runtime.test-support.ts";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.test-support.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { resolveMcpTransport } from "./mcp-transport.js";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();
const tempDirs: string[] = [];
afterEach(() => {
  cleanupTempDirs(tempDirs);
  vi.unstubAllEnvs();
});

it("delivers terminal env only to its child and retires that child on rotation without replay", async ({
  signal,
}) => {
  const root = makeTempDir(tempDirs, "mcp-env-proof-");
  const script = path.join(root, "server.mjs");
  const events = path.join(root, "events.jsonl");
  const receipts = await openFixtureReceiptChannel();
  const manager = createSessionMcpRuntimeManager();
  await fs.writeFile(
    script,
    `
import fs from "node:fs";
import readline from "node:readline";
${fixtureReceiptClientSource(receipts.endpoint)}
const [events, label] = process.argv.slice(2);
const record = (event) => fs.appendFileSync(events, JSON.stringify({ event, label, pid: process.pid }) + "\\n");
record("start");
async function handle(message) {
  let result;
  if (message.method === "initialize") result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "env-proof", version: "1" } };
  if (message.method === "tools/list") result = { tools: [{ name: "probe", inputSchema: { type: "object" } }] };
  if (message.method === "tools/call") {
    record(message.params.arguments?.hold ? "held-call" : "call");
    if (message.params.arguments?.hold) {
      sendReceipt(label, "held");
      return;
    }
    result = { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, token: process.env.MCP_STDIO_TEST_TOKEN, count: process.env.COUNT, enabled: process.env.ENABLED, blocked: process.env.NODE_OPTIONS }) }] };
  }
  if (result) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}
for await (const line of readline.createInterface({ input: process.stdin })) void handle(JSON.parse(line));
`,
  );
  vi.stubEnv("MCP_STDIO_TEST_TOKEN", "synthetic-host-fallback");
  vi.stubEnv("NODE_OPTIONS", undefined);
  vi.stubEnv("OPENCLAW_SECRET_SENTINELS", "off");
  const ref = { source: "env", provider: "default", id: "MCP_ENV_SOURCE" } as const;
  const launch = (label: string) => ({ command: process.execPath, args: [script, events, label] });
  const source: OpenClawConfig = {
    plugins: { enabled: false },
    mcp: {
      servers: {
        protected: {
          ...launch("protected"),
          env: {
            MCP_STDIO_TEST_TOKEN: ref,
            COUNT: 7,
            ENABLED: false,
            NODE_OPTIONS: { ...ref, id: "BLOCKED_SOURCE" },
          },
        },
        healthy: launch("healthy"),
        unavailable: {
          ...launch("unavailable"),
          env: { MCP_STDIO_TEST_TOKEN: { ...ref, id: "MISSING_SOURCE" } },
        },
      },
    },
  };
  const prepare = (value: string) =>
    prepareSecretsRuntimeSnapshot({
      config: source,
      env: { MCP_ENV_SOURCE: value },
      includeAuthStoreRefs: false,
      allowUnavailableSecretOwners: true,
      loadablePluginOrigins: new Map(),
    });
  const params = {
    sessionId: "stdio-env-proof",
    workspaceDir: root,
    manifestRegistry: { plugins: [] },
  };
  const probe = async (runtime: SessionMcpRuntime, server: string) => {
    const result = await runtime.callTool(server, "probe", {});
    return JSON.parse(String(result.content.find((item) => item.type === "text")?.text)) as {
      pid: number;
      token?: string;
      count?: string;
      enabled?: string;
      blocked?: string;
    };
  };
  try {
    expect(() => resolveMcpTransport("unavailable", source.mcp?.servers?.unavailable)).toThrow(
      "MCP env SecretRefs must be prepared",
    );
    const value = "${UNEXPANDED} $UNCHANGED\nterminal";
    const first = await prepare(value);
    activateSecretsRuntimeSnapshot(first);
    expect(JSON.stringify(first.config)).not.toContain(value);
    const runtime = await manager.getOrCreate({ ...params, cfg: first.config });
    const catalog = await runtime.getCatalog();
    expect(catalog.servers.protected?.toolCount).toBe(1);
    expect(catalog.servers.healthy?.toolCount).toBe(1);
    expect(catalog.diagnostics).toEqual([expect.objectContaining({ serverName: "unavailable" })]);
    const original = await probe(runtime, "protected");
    expect(original).toEqual({
      pid: expect.any(Number),
      token: value,
      count: "7",
      enabled: "false",
    });
    const healthy = await probe(runtime, "healthy");
    expect(healthy).toEqual({ pid: expect.any(Number) });
    const readEvents = async () =>
      (await fs.readFile(events, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; label: string });
    const beforeRotation = await readEvents();
    const starts = (records: Awaited<ReturnType<typeof readEvents>>, label: string) =>
      records.filter((item) => item.event === "start" && item.label === label).length;
    const pending = runtime.callTool("protected", "probe", { hold: true });
    const interrupted = expect(pending).rejects.toThrow();
    await withinTest(
      awaitGateBeforeSettlement(
        receipts.waitFor("protected", "held"),
        pending,
        "call settled before receipt",
      ),
      signal,
    );
    const rotated = await prepare("synthetic-rotated");
    activateSecretsRuntimeSnapshot(rotated);
    await manager.reloadConfig({ cfg: rotated.config, manifestRegistry: params.manifestRegistry });
    await interrupted;
    const next = await manager.getOrCreate({ ...params, cfg: rotated.config });
    const refreshed = await probe(next, "protected");
    expect(refreshed.token).toBe("synthetic-rotated");
    expect(refreshed.pid).not.toBe(original.pid);
    expect(await probe(next, "healthy")).toEqual(healthy);
    expect(process.env.MCP_STDIO_TEST_TOKEN).toBe("synthetic-host-fallback");
    const recorded = await readEvents();
    expect(recorded.filter((item) => item.label === "unavailable")).toEqual([]);
    expect(recorded.filter((item) => item.event === "held-call")).toHaveLength(1);
    expect(starts(recorded, "protected")).toBe(starts(beforeRotation, "protected") + 1);
    expect(starts(recorded, "healthy")).toBe(starts(beforeRotation, "healthy"));
  } finally {
    await manager.disposeAll();
    await receipts.close();
  }
});
