import { appendFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { resolveCliStartupPolicy } from "../cli/command-startup-policy.js";
import { bootstrapGatewayRun } from "../cli/gateway-cli/run-command.js";
import { resolveGatewayStartupFailureExitCode } from "../cli/gateway-cli/startup-maintenance.js";
import { testApi as configGuardTestApi } from "../cli/program/config-guard.js";
import * as serviceInstallation from "../cli/run-main-service-installation.js";
import { createGatewayDispatchStartupTrace } from "../cli/startup-trace.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { runDoctorHealthFlow } from "../flows/doctor-health.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import * as snapshotSource from "../infra/sqlite-snapshot-source.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_V24_SQL } from "../state/openclaw-agent-schema-v24.test-support.js";
import { recordOpenClawDatabaseQuarantine } from "../state/openclaw-quarantine-store.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveDatabasePath } from "../state/openclaw-state-db.paths.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import * as schemaMigrations from "./doctor-schema-migrations.js";

// mock-isolation: Keep Doctor's offline activation repair reachable without startup migrations.
vi.mock("../state/state-upgrade-startup.js", () => ({
  upgradeStateOnGatewayStart: vi.fn(async () => {}),
}));
vi.mock("../cli/run-main-service-installation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof serviceInstallation>()),
  readOwnGatewayServiceCommand: vi.fn(),
}));
const test = it.runIf(process.platform === "linux");

afterEach(async () => {
  await cleanupSessionStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture(run: (pathname: string, home: string) => Promise<void>, version = 24) {
  await withDoctorConfigPreflightHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      meta: { migrations: { webhookListeners: true } },
      agents: { defaults: { workspace: path.join(home, "workspace") } },
    });
    openOpenClawStateDatabase();
    await cleanupSessionStateForTest();
    const pathname = path.join(stateDir, "agents", "openclaw", "agent", "openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(pathname), { recursive: true });
    {
      using db = new DatabaseSync(pathname);
      db.exec(
        version === 24 ? OPENCLAW_AGENT_SCHEMA_V24_SQL : getOpenClawAgentMigrationSchema(version),
      );
      db.exec(`PRAGMA user_version=${version};
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
        VALUES ('primary', 'agent', ${version}, 'openclaw', 1, 1);
        INSERT INTO cache_entries (scope, key, value_json, updated_at)
        VALUES ('activation', 'canary', '"retained"', 1);`);
    }
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "openclaw");
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "gateway");
    vi.mocked(serviceInstallation.readOwnGatewayServiceCommand).mockResolvedValue({
      programArguments: ["node", "openclaw", "gateway"],
    });
    await run(pathname, home);
  });
}

const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit(code: number): never {
    throw new Error(`unexpected exit ${code}`);
  },
};

/** Records the database file of every integrity PRAGMA, on the main thread and in SQLite workers. */
async function recordIntegrityScans(dir: string): Promise<() => Promise<string[]>> {
  const log = path.join(dir, "integrity-scans.log");
  const preload = path.join(dir, "record-integrity-scans.cjs");
  const pattern = /PRAGMA\s+(?:\w+\.)?(?:integrity|quick)_check/i;
  await fs.writeFile(log, "");
  await fs.writeFile(
    preload,
    `const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
for (const method of ["prepare", "exec"]) {
  const run = DatabaseSync.prototype[method];
  DatabaseSync.prototype[method] = function (sql, ...args) {
    if (${pattern}.test(String(sql))) fs.appendFileSync(${JSON.stringify(log)}, this.location() + "\\n");
    return run.call(this, sql, ...args);
  };
}`,
  );
  for (const [key, value] of Object.entries(sqliteWorkerPreloadEnv(preload))) {
    vi.stubEnv(key, value);
  }
  const sqlite = requireNodeSqlite().DatabaseSync;
  for (const method of ["prepare", "exec"] as const) {
    const run = sqlite.prototype[method] as (this: DatabaseSync, ...args: unknown[]) => unknown;
    vi.spyOn(sqlite.prototype, method).mockImplementation(function (
      this: DatabaseSync,
      ...args: unknown[]
    ) {
      if (pattern.test(String(args[0]))) {
        appendFileSync(log, `${this.location()}\n`);
      }
      return run.apply(this, args);
    } as never);
  }
  return async () => (await fs.readFile(log, "utf8")).split("\n");
}

async function bootstrap() {
  configGuardTestApi.resetConfigGuardStateForTests();
  const argv = ["node", "openclaw", "gateway", "run"];
  await withAgentDatabaseStartupAdmission(
    () =>
      withLiveStateReads(() =>
        bootstrapGatewayRun({
          opts: {},
          runtime,
          commandPath: ["gateway", "run"],
          startupPolicy: resolveCliStartupPolicy({
            argv,
            commandPath: ["gateway", "run"],
            jsonOutputMode: false,
          }),
          startupTrace: createGatewayDispatchStartupTrace(argv, "cli.main"),
        }),
      ),
    { deferInspections: false },
  );
}

test("backs up and migrates a managed activation, preserving data and skipping repair on healthy restart", async () => {
  await fixture(async (pathname, home) => {
    const scans = await recordIntegrityScans(home);
    const migrate = schemaMigrations.prepareDoctorDatabaseMigrations;
    vi.spyOn(schemaMigrations, "prepareDoctorDatabaseMigrations").mockImplementationOnce(
      async (params) => {
        const result = await migrate(params);
        return {
          ...result,
          warnings: [...result.warnings, "synthetic completion receipt warning"],
        };
      },
    );
    await bootstrap();
    // Automatic activation never scans live databases; Doctor may verify its backup copies.
    const live = [pathname, resolveDatabasePath({ env: process.env })];
    const liveLocations = new Set([
      ...live,
      ...(await Promise.all(live.map((file) => fs.realpath(file)))),
    ]);
    expect((await scans()).filter((location) => liveLocations.has(location))).toEqual([]);
    expect(runtime.error).toHaveBeenCalledWith("synthetic completion receipt warning");
    {
      using db = new DatabaseSync(pathname, { readOnly: true });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({
        user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(
        db.prepare("SELECT value_json FROM cache_entries WHERE scope='activation'").get(),
      ).toEqual({ value_json: '"retained"' });
    }
    const before = await fs.readdir(path.dirname(pathname));
    const backup = before.find((file) => file.endsWith(".bak"));
    expect(backup).toBeDefined();
    {
      using db = new DatabaseSync(path.join(path.dirname(pathname), backup!), { readOnly: true });
      expect(
        db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key='primary'").get(),
      ).toEqual({ schema_version: 24 });
    }
    const repairs = runtime.log.mock.calls.filter(([line]) =>
      String(line).startsWith("Systemd activation:"),
    );
    expect(repairs).toHaveLength(1);
    await cleanupSessionStateForTest();
    await bootstrap();
    expect(await fs.readdir(path.dirname(pathname))).toEqual(before);
    expect(
      runtime.log.mock.calls.filter(([line]) => String(line).startsWith("Systemd activation:")),
    ).toHaveLength(1);
  });
});

// The whole update Doctor pass is the contract: any owner on it could reintroduce a live scan.
// It runs for about a minute and longer under load, so it gets its own budget.
test("an update's Doctor pass migrates live stores without scanning them", async () => {
  await fixture(async (pathname, home) => {
    const scans = await recordIntegrityScans(home);
    // The options update-command-migrate and the migrated-finalize worker pass.
    await runDoctorHealthFlow(runtime, {
      repair: true,
      nonInteractive: true,
      workspaceSuggestions: false,
    });
    const live = [pathname, resolveDatabasePath({ env: process.env })];
    const liveLocations = new Set([
      ...live,
      ...(await Promise.all(live.map((file) => fs.realpath(file)))),
    ]);
    expect((await scans()).filter((location) => liveLocations.has(location))).toEqual([]);
    using db = new DatabaseSync(pathname, { readOnly: true });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
  });
}, 300_000);

test("keeps an unrelated orphan session window through an automatic version migration without scanning", async () => {
  const version = OPENCLAW_AGENT_SCHEMA_VERSION - 2;
  await fixture(async (pathname, home) => {
    {
      using db = new DatabaseSync(pathname);
      db.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('orphan', 'orphan', 1, 1);`);
    }
    const scans = await recordIntegrityScans(home);
    await bootstrap();
    const live = [pathname, resolveDatabasePath({ env: process.env })];
    const liveLocations = new Set([
      ...live,
      ...(await Promise.all(live.map((file) => fs.realpath(file)))),
    ]);
    expect((await scans()).filter((location) => liveLocations.has(location))).toEqual([]);
    using db = new DatabaseSync(pathname, { readOnly: true });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(db.prepare("SELECT session_id FROM session_windows").all()).toEqual([
      { session_id: "orphan" },
    ]);
  }, version);
});

test("preserves and removes an orphan session window its automatic migration validates, without scanning", async () => {
  await fixture(async (pathname, home) => {
    {
      using db = new DatabaseSync(pathname);
      db.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('orphan', 'orphan', 1, 1);`);
    }
    const scans = await recordIntegrityScans(home);
    await bootstrap();
    const live = [pathname, resolveDatabasePath({ env: process.env })];
    const liveLocations = new Set([
      ...live,
      ...(await Promise.all(live.map((file) => fs.realpath(file)))),
    ]);
    expect((await scans()).filter((location) => liveLocations.has(location))).toEqual([]);
    {
      using db = new DatabaseSync(pathname, { readOnly: true });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({
        user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(db.prepare("SELECT session_id FROM session_windows").all()).toEqual([]);
    }
    const recovery = (await fs.readdir(path.dirname(pathname))).find((file) =>
      file.startsWith("openclaw-session-window-recovery-"),
    );
    expect(recovery).toBeDefined();
    using backup = new DatabaseSync(
      path.join(path.dirname(pathname), recovery!, "database.sqlite"),
      { readOnly: true },
    );
    expect(backup.prepare("SELECT session_id FROM session_windows").all()).toEqual([
      { session_id: "orphan" },
    ]);
  });
});

test("leaves a quarantined older store unmigrated for checked Doctor recovery", async () => {
  await fixture(async (pathname) => {
    {
      using db = new DatabaseSync(pathname);
      db.exec(`INSERT INTO cache_entries (scope, key, value_json, updated_at)
        VALUES ('activation', 'blob', CAST('"raw"' AS BLOB), 1);`);
    }
    recordOpenClawDatabaseQuarantine(pathname, "corrupt index", {
      env: process.env,
      assertCurrent() {},
    });
    // Activation refuses or exits; either way the store must not be rewritten.
    await bootstrap().catch(() => undefined);
    using db = new DatabaseSync(pathname, { readOnly: true });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 24 });
    // Text normalization is a migration write too.
    expect(
      db.prepare("SELECT typeof(value_json) AS kind FROM cache_entries WHERE key = 'blob'").get(),
    ).toEqual({ kind: "blob" });
  });
});

test("migrates a store that predates session windows on activation", async () => {
  await fixture(async (pathname) => {
    await bootstrap();
    using db = new DatabaseSync(pathname, { readOnly: true });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
  }, 13);
});

test("reads a healthy, cleanly closed agent store in place on activation instead of copying it", async () => {
  await fixture(async (pathname, home) => {
    await bootstrap();
    await cleanupSessionStateForTest({ stateDir: path.join(home, ".openclaw") });
    {
      using db = new DatabaseSync(pathname);
      expect(db.prepare("PRAGMA journal_mode=WAL").get()).toEqual({ journal_mode: "wal" });
    }
    const family = await fs.readdir(path.dirname(pathname));
    expect(family.filter((file) => /-(wal|shm|journal)$/.test(file))).toEqual([]);
    const snapshots = vi.spyOn(snapshotSource, "prepareSqliteReadOnlyLocation");
    runtime.log.mockClear();
    await bootstrap();
    const agentPath = await fs.realpath(pathname);
    expect(snapshots.mock.calls.map(([source]) => source)).not.toContain(agentPath);
    expect(
      runtime.log.mock.calls.filter(([line]) => String(line).startsWith("Systemd activation:")),
    ).toEqual([]);
  });
});

it.each(["ordinary", "child", "newer", "corrupt", "foreign"])(
  "preserves %s state without activation repair",
  async (kind) => {
    await fixture(async (pathname) => {
      if (kind === "ordinary") {
        vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
      } else if (kind === "child") {
        vi.mocked(serviceInstallation.readOwnGatewayServiceCommand).mockResolvedValue(undefined);
      } else if (kind === "corrupt") {
        await fs.writeFile(pathname, "synthetic corrupt database");
      } else {
        using db = new DatabaseSync(pathname);
        db.exec(
          kind === "newer"
            ? `PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION + 1}`
            : "UPDATE schema_meta SET agent_id='foreign'",
        );
      }
      const before = await fs.readFile(pathname);
      await expect(bootstrap()).rejects.toThrow();
      expectBytesEqual(await fs.readFile(pathname), before, pathname);
      expect((await fs.readdir(path.dirname(pathname))).some((file) => file.includes(".bak"))).toBe(
        false,
      );
    });
  },
);

test("parks failed activation repair without migrating unbacked state", async () => {
  await fixture(async (pathname) => {
    const before = await fs.readFile(pathname);
    vi.spyOn(schemaMigrations, "prepareDoctorDatabaseMigrations").mockRejectedValueOnce(
      new Error("synthetic pre-migration backup refusal"),
    );
    const failure = await bootstrap().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("synthetic pre-migration backup refusal");
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(78);
    expectBytesEqual(await fs.readFile(pathname), before, pathname);
    expect((await fs.readdir(path.dirname(pathname))).some((file) => file.includes(".bak"))).toBe(
      false,
    );
  });
});
