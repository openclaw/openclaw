import "../src/test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import {
  withCliHome,
  expectFailure,
  expectCliError,
  runIsolatedCli,
  cliCase,
  isolatedEnv,
} from "./cli-json-stdout-contract.test-support.js";

afterEach(() => clearRuntimeConfigSnapshot());

async function seedTrajectorySession(tempHome: string, sessionKey: string) {
  const stateDir = path.join(tempHome, "isolated-state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    OPENCLAW_CONFIG_PATH: path.join(tempHome, "missing-openclaw.json"),
    OPENCLAW_STATE_DIR: stateDir,
  };
  delete env.OPENCLAW_HOME;
  const [{ upsertSessionEntryCore }, { closeOpenClawAgentDatabaseByPath }] = await Promise.all([
    import("../src/config/sessions/session-accessor.js"),
    import("../src/state/openclaw-agent-db.js"),
  ]);
  setRuntimeConfigSnapshot({});
  await upsertSessionEntryCore(
    { agentId: "main", env, sessionKey },
    { sessionId: "trajectory-process-session", updatedAt: 1 },
  );
  closeOpenClawAgentDatabaseByPath(
    path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
  );
}

const invalidActive = "--active must be a positive number of minutes, for example --active 30.";
const invalidLimit = '--limit must be a positive integer or "all", for example --limit 25.';

it("does not prescribe media migration for an unidentified session database", async () => {
  await withCliHome(async (home) => {
    const env = isolatedEnv(home);
    await fs.writeFile(
      env.OPENCLAW_CONFIG_PATH,
      JSON.stringify({ agents: { entries: { work: {} } } }),
    );
    const agentDir = path.join(env.OPENCLAW_STATE_DIR, "agents", "work", "agent");
    const store = path.join(agentDir, "openclaw-agent.sqlite");
    await fs.mkdir(agentDir, { recursive: true });
    {
      using database = new DatabaseSync(store);
      database.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    }

    const result = runIsolatedCli(home, ["sessions", "list", "--agent", "work", "--json"], {
      inheritEnvironment: false,
    });
    expect(result.status, result.stderr).toBe(1);
    expectCliError(
      result.stdout,
      expect.stringContaining(`${store} has no OpenClaw agent ownership metadata`),
    );
    expect(result.stdout + result.stderr).not.toContain("migrate persisted media");
  });
});

it.each([
  cliCase("sessions --active 0", { message: invalidActive, human: true }),
  cliCase("sessions --limit 0", { message: invalidLimit, human: true, commander: true }),
  cliCase("sessions --json --active 0", { message: invalidActive }),
  cliCase("sessions --json --limit 0", { message: invalidLimit, commander: true }),
  cliCase("sessions --json --active 0", { message: invalidActive, tty: true }),
  cliCase(
    "sessions export-trajectory --session-key agent:main:trajectory-process --workspace $TRAJECTORY_WORKSPACE --json",
    {
      message: "Failed to export trajectory: injected trajectory exporter failure",
      exporterFailure: true,
    },
  ),
  cliCase(["sessions", "compact", "agent:main:test", "--agent", " ", "--json"], {
    message: "--agent must not be blank",
    tty: true,
  }),
])("renders sessions $name through the canonical failure owner", async (testCase) => {
  await withCliHome(async (tempHome) => {
    if ("exporterFailure" in testCase) {
      await seedTrajectorySession(tempHome, "agent:main:trajectory-process");
    }
    const args = testCase.args.map((arg) => (arg === "$TRAJECTORY_WORKSPACE" ? tempHome : arg));
    const result = runIsolatedCli(tempHome, args, {
      ...testCase,
      env: { OPENCLAW_GATEWAY_PORT: "29791" },
      source: [
        'import net from "node:net";',
        'net.Socket.prototype.connect = function () { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
        'globalThis.fetch = async () => { throw new Error("AUTOQA_NETWORK_FORBIDDEN"); };',
        ...("exporterFailure" in testCase
          ? [
              'import fs from "node:fs/promises";',
              "const originalRealpath = fs.realpath;",
              `fs.realpath = async (target, ...args) => { if (target === ${JSON.stringify(tempHome)}) { throw new Error("injected trajectory exporter failure"); } return originalRealpath(target, ...args); };`,
            ]
          : []),
      ],
    });

    expectFailure(result, testCase.message, {
      ...testCase,
      cleanHuman: true,
      once: true,
      network: true,
    });
  });
});

it.each([
  { name: "direct JSON export", encoded: false, json: true },
  { name: "encoded request precedence with plain output", encoded: true, json: false },
])("preserves successful trajectory $name", async (testCase) => {
  await withCliHome(async (tempHome) => {
    const sessionKey = "agent:main:trajectory-process";
    await seedTrajectorySession(tempHome, sessionKey);
    const output = testCase.encoded ? "encoded-export" : "direct-export";
    const args = [
      "sessions",
      "export-trajectory",
      "--session-key",
      testCase.encoded ? "agent:main:missing" : sessionKey,
      "--output",
      "direct-export",
      "--workspace",
      tempHome,
    ];
    if (testCase.encoded) {
      args.push(
        "--request-json-base64",
        Buffer.from(JSON.stringify({ sessionKey, output }), "utf8").toString("base64url"),
      );
    }
    if (testCase.json) {
      args.push("--json");
    }

    const result = runIsolatedCli(tempHome, args, { env: { OPENCLAW_GATEWAY_PORT: "29791" } });

    expect(result.status, result.stderr).toBe(0);
    if (testCase.json) {
      expect(JSON.parse(result.stdout)).toMatchObject({
        displayPath: `.openclaw/trajectory-exports/${output}`,
        sessionId: "trajectory-process-session",
      });
    } else {
      expect(result.stdout).toContain("✅ Trajectory exported!");
      expect(result.stdout).toContain(`.openclaw/trajectory-exports/${output}`);
      expect(result.stdout).toContain("trajectory-process-session");
    }
    await fs.access(
      path.join(tempHome, ".openclaw", "trajectory-exports", output, "manifest.json"),
    );
  });
});
