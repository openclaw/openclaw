import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import {
  prepareGatewayCliFixture,
  runIsolatedGatewayCli,
  tempDirs,
} from "./gateway-backed-exit.process.test-support.js";
import { startGateway } from "./gateway-backed-exit.test-helpers.js";

it("reads deep status concurrently from a running Gateway and a stopped Gateway's large store", async () => {
  const root = tempDirs.make("openclaw-deep-status-", process.env.OPENCLAW_STATUS_TEST_SCRATCH);
  const crash = { bootId: "rpc-crash", pid: 17, startedAtMs: 3_000, detectedAtMs: 4_000 };
  const storedCrash = { ...crash, bootId: "stored-crash" };
  let publishesCrashHistory = true;
  const gateway = await startGateway({ health: { recentCrashes: [crash] } }, () => ({
    methods: publishesCrashHistory ? ["health"] : [],
    auth: { role: "operator", scopes: ["operator.read"] },
  }));
  const fixture = await prepareGatewayCliFixture(
    root,
    { mode: "local", port: gateway.port, auth: { mode: "none" } },
    { plugins: { enabled: false } },
  );
  const databasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: fixture.stateDir });
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  {
    using database = new DatabaseSync(databasePath);
    database.exec(`
      PRAGMA journal_mode = WAL;
      ${OPENCLAW_STATE_SCHEMA_SQL}
      PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
    `);
  }
  await fs.truncate(databasePath, 256 * 1024 * 1024);
  using writer = new DatabaseSync(databasePath);
  writer.exec(`
    INSERT INTO gateway_boot_lifecycle VALUES
      ('prior-boot', 1, 1000, 2000, 'clean_stop', NULL, 'stop (SIGTERM)');
  `);
  writer
    .prepare(
      "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
    )
    .run("gateway.crashes", JSON.stringify({ recent: [storedCrash] }), 4_000);
  const copyLog = path.join(root, "copies");
  await fs.writeFile(copyLog, "");
  const preload = path.join(root, "record-copy.cjs");
  await fs.writeFile(
    preload,
    `const fs = require("node:fs");
const path = require("node:path");
const record = (file) => fs.appendFileSync(${JSON.stringify(copyLog)}, String(file) + "\\n");
const child = process.argv.indexOf("--openclaw-sqlite-readonly-child");
if (child !== -1 && ["sync", "async", "staged-sync", "staged-async", "metadata", "consolidated"].includes(process.argv[child + 1])) {
  record(process.argv.slice(child));
}
const open = fs.openSync;
fs.openSync = function(file, ...args) {
  if (typeof file === "string" && path.basename(file) === "database.sqlite.partial") record(file);
  return open.call(this, file, ...args);
};
require("node:module").syncBuiltinESMExports();
`,
  );

  const runCli = (args: string[]) =>
    runIsolatedGatewayCli({
      ...fixture,
      args,
      env: {
        ...sqliteWorkerPreloadEnv(preload),
        XDG_CACHE_HOME: path.join(root, "cache"),
      },
    });
  const runStatus = () => runCli(["gateway", "status", "--deep", "--json", "--timeout", "3000"]);
  for (const phase of ["rpc", "local-fallback", "stopped"] as const) {
    const online = phase !== "stopped";
    publishesCrashHistory = phase === "rpc";
    if (!online) {
      await gateway.close();
      writer.close();
    }
    const before = await fs.stat(databasePath, { bigint: true });
    const onlineWal = online ? await fs.readFile(`${databasePath}-wal`) : undefined;
    for (const result of await Promise.all([runStatus(), runStatus()])) {
      const copies = await fs.readFile(copyLog, "utf8");
      expect(copies, "SQLite snapshot workers and copy destinations").toBe("");
      expect(result, result.stderr || result.stdout).toMatchObject({ code: 0, signal: null });
      expect(JSON.parse(result.stdout)).toMatchObject({
        config: { cli: { valid: true } },
        gateway: {
          port: gateway.port,
          recentCrashes: [publishesCrashHistory ? crash : storedCrash],
          lastShutdown: { reason: "stop (SIGTERM)", completedAtMs: 2_000 },
        },
        rpc: { ok: online, kind: "connect" },
      });
    }
    expect(await fs.stat(databasePath, { bigint: true })).toMatchObject({
      size: before.size,
      mtimeNs: before.mtimeNs,
    });
    if (onlineWal) {
      expect(await fs.readFile(`${databasePath}-wal`)).toEqual(onlineWal);
    }
    if (phase === "local-fallback") {
      writer.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`);
      const result = await runStatus();
      writer.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
      expect(result.code).toBe(1);
      expect(JSON.stringify(JSON.parse(result.stdout))).toContain("newer");
      expect(await fs.readFile(copyLog, "utf8")).toBe("");
    }
  }
  expect(gateway.calls).toEqual(["health", "health"]);
  const ownership = await runCli(["database", "ownership", "status", "--json"]);
  expect(ownership, ownership.stderr).toMatchObject({ code: 1, signal: null });
  expect(JSON.stringify(JSON.parse(ownership.stdout))).toContain("openclaw database preflight");
  const preview = await runCli(["templates", "add", path.join(root, "CLAW.md"), "--dry-run"]);
  expect(preview.code).toBe(1);
  expect(preview.stderr).toContain("The snapshot limit is 64 MiB");
  expect(await fs.readFile(copyLog, "utf8")).toBe("");
  const configReads = [
    { args: ["get", "plugins"], expected: { enabled: false } },
    { args: ["schema"], expected: { properties: { plugins: expect.any(Object) } } },
    { args: ["validate"], expected: { valid: true } },
  ];
  for (const { args, expected } of configReads) {
    const result = await runCli(["config", ...args, "--json"]);
    expect(result, result.stderr || result.stdout).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject(expected);
    expect(await fs.readFile(copyLog, "utf8"), `config ${args.join(" ")} SQLite copies`).toBe("");
  }
  const overview = await runCli(["status", "--json", "--timeout", "2000"]);
  expect(overview, overview.stderr || overview.stdout).toMatchObject({ code: 0, signal: null });
  expect(JSON.parse(overview.stdout)).toMatchObject({ sessions: expect.any(Object) });
  expect(await fs.readFile(copyLog, "utf8"), "status overview SQLite copies").toBe("");
}, 45_000);
