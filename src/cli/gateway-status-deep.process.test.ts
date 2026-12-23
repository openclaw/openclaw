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

const crash = { bootId: "rpc-crash", pid: 17, startedAtMs: 3_000, detectedAtMs: 4_000 };
const storedCrash = { ...crash, bootId: "stored-crash" };

async function prepareLargeState(port: number) {
  const root = tempDirs.make("openclaw-deep-status-", process.env.OPENCLAW_STATUS_TEST_SCRATCH);
  const fixture = await prepareGatewayCliFixture(
    root,
    { mode: "local", port, auth: { mode: "none" } },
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
  return { root, databasePath, copyLog, runCli };
}

function seedHistory(writer: DatabaseSync) {
  writer.exec(`
    INSERT INTO gateway_boot_lifecycle VALUES
      ('prior-boot', 1, 1000, 2000, 'clean_stop', NULL, 'stop (SIGTERM)');
  `);
  writer
    .prepare(
      "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
    )
    .run("gateway.crashes", JSON.stringify({ recent: [storedCrash] }), 4_000);
}

it("reads concurrent deep status without copying a large state database", async () => {
  let publishesCrashHistory = true;
  const gateway = await startGateway({ health: { recentCrashes: [crash] } }, () => ({
    methods: publishesCrashHistory ? ["health"] : [],
    auth: { role: "operator", scopes: ["operator.read"] },
  }));
  const { databasePath, copyLog, runCli } = await prepareLargeState(gateway.port);
  using writer = new DatabaseSync(databasePath);
  seedHistory(writer);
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
}, 45_000);

it("reads local CLI reports without copying a large state database", async () => {
  const gateway = await startGateway({});
  await gateway.close();
  const { root, databasePath, copyLog, runCli } = await prepareLargeState(gateway.port);
  {
    using writer = new DatabaseSync(databasePath);
    seedHistory(writer);
  }
  const ownership = await runCli(["database", "ownership", "status", "--json"]);
  expect(ownership, ownership.stderr).toMatchObject({ code: 1, signal: null });
  expect(JSON.stringify(JSON.parse(ownership.stdout))).toContain("openclaw database preflight");
  const preview = await runCli(["templates", "add", path.join(root, "CLAW.md"), "--dry-run"]);
  expect(preview.code).toBe(1);
  expect(preview.stderr).toContain("The snapshot limit is 64 MiB");
  expect(await fs.readFile(copyLog, "utf8")).toBe("");
  const archive = path.join(root, "dry-run.tar.gz");
  const localReads = [
    { args: ["config", "get", "plugins"], expected: { enabled: false } },
    { args: ["config", "schema"], expected: { properties: { plugins: expect.any(Object) } } },
    { args: ["config", "validate"], expected: { valid: true } },
    { args: ["status", "--timeout", "2000"], expected: { sessions: expect.any(Object) } },
    {
      args: ["channels", "status", "--timeout", "2000"],
      expected: { gatewayReachable: false, configOnly: true },
    },
    {
      args: ["backup", "create", "--dry-run", "--output", archive],
      expected: { dryRun: true, archivePath: archive, assets: expect.any(Array) },
    },
  ];
  for (const { args, expected } of localReads) {
    const result = await runCli([...args, "--json"]);
    expect(result, result.stderr || result.stdout).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject(expected);
    expect(await fs.readFile(copyLog, "utf8"), `${args.slice(0, 2).join(" ")} SQLite copies`).toBe(
      "",
    );
  }
  await expect(fs.stat(archive)).rejects.toMatchObject({ code: "ENOENT" });
}, 45_000);
