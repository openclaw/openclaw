import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { waitForFixtureFile } from "../../test/helpers/process-wait.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeSubagentRunValuesInDatabase } from "../agents/subagents/registry/subagent-registry.store.kernel.js";
import { readSelectedSessionEntryRows } from "../config/sessions/session-accessor.sqlite-entry-select.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-errors.js";
import {
  acquireGatewayStateOwner,
  acquireStateDatabaseSchemaLease,
} from "../infra/gateway-state-owner.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  readSqliteCleanCloseSeal,
  writeSqliteCleanCloseSeal,
} from "../infra/sqlite-clean-close-seal.js";
import {
  revokeSqliteDatabaseAdmissionsForPath,
  retireSqliteDatabaseAdmissionForPath,
  readSqliteDatabaseCleanClose,
} from "../infra/sqlite-database-admission.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import * as integrity from "../infra/sqlite-integrity.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { updateRunLedgerSchema } from "../infra/update-run-write.js";
import { readAgentDatabaseAdmissionRefusal } from "./agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import {
  supportedVersions,
  closeDatabases,
  databaseFixture,
  agentConfig,
  expectFiles,
  openRawDatabase,
  rejectSnapshot,
} from "./database-preflight-fixtures.test-support.js";
import {
  openOpenClawAgentDatabaseReadOnly,
  withFreshOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "./openclaw-agent-db-readonly-open.js";
import {
  closeOpenClawAgentDatabaseByPath,
  withOpenClawAgentDatabaseAsync,
} from "./openclaw-agent-db.js";
import { createAgentSchemaInspectionWorker } from "./openclaw-agent-schema-inspection-worker.js";
import {
  expectLiveReadSourceManifest,
  snapshotPreflightSourceManifest,
} from "./openclaw-database-preflight.test-support.js";
import { sqliteDatabaseSealSchemaFor } from "./openclaw-database-seal-schema.js";
import { registerOpenClawStateDatabaseAsyncResource } from "./openclaw-state-db-cache.js";
import {
  closeOpenClawStateDatabase,
  closeOpenClawStateDatabaseAsync,
  runOpenClawStateWriteTransaction,
} from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  closeDatabases();
});

function transcriptRows(reader: OpenClawAgentReadOnlyDatabase) {
  return readSelectedSessionEntryRows(reader, ["synthetic"], "full", undefined, {
    includeRowTranscriptProjection: true,
  });
}

it.each(["schema lease", "offline maintenance"] as const)(
  "handles a foreign %s observed by the native startup inspection child",
  async (holder) => {
    const fixture = databaseFixture(tempDirs.make("startup-inspection-handoff-"));
    const { path: pathname } = fixture.state();
    await closeOpenClawStateDatabaseAsync();
    const lease =
      holder === "schema lease"
        ? acquireStateDatabaseSchemaLease(pathname)
        : acquireGatewayStateOwner({ databasePath: pathname });
    const receipt = path.join(fixture.dir, "observed-owner");
    const preload = path.join(fixture.dir, "observe-owner.cjs");
    try {
      fs.writeFileSync(
        preload,
        [
          'const fs = require("node:fs");',
          "const read = fs.readFileSync;",
          "fs.readFileSync = function (file, ...args) {",
          "  const raw = read.call(this, file, ...args);",
          "  if (file === " + JSON.stringify(lease.path) + ") {",
          "    fs.writeFileSync(" + JSON.stringify(receipt) + ', "observed");',
          "  }",
          "  return raw;",
          "};",
        ].join("\n"),
      );
      for (const [key, value] of Object.entries(sqliteWorkerPreloadEnv(preload))) {
        vi.stubEnv(key, value);
      }
      await using worker = createAgentSchemaInspectionWorker();
      const inspection = worker.inspectState(
        {
          pathname,
          supportedVersion: supportedVersions.state,
          requireStartupMigrationReadiness: true,
          purpose: "runtime",
        },
        undefined,
      );
      const asserted =
        holder === "schema lease"
          ? expect(inspection).resolves.toMatchObject({
              schemas: { incompatible: [], indeterminate: [] },
              registeredDatabases: [],
            })
          : expect(inspection).rejects.toBeInstanceOf(StateDatabaseOfflineMaintenanceError);
      void asserted.catch(() => {});
      if (holder === "schema lease") {
        await waitForFixtureFile(receipt, inspection);
        lease.release();
      }
      await asserted;
    } finally {
      lease.release();
      vi.unstubAllEnvs();
    }
  },
);

it("cold-loads a compatible storage seal without validation SQL or snapshots", async () => {
  const fixture = databaseFixture(tempDirs.make("openclaw-clean-startup-"));
  const { path: agentPath } = fixture.agent();
  closeOpenClawAgentDatabaseByPath(agentPath);
  closeOpenClawStateDatabase();
  expect(readSqliteDatabaseCleanClose(agentPath)).toBe(true);
  expectFiles([`${agentPath}-wal`, `${agentPath}-shm`], false);
  retireSqliteDatabaseAdmissionForPath(agentPath);
  const before = fs.readFileSync(agentPath);
  const validate = vi.spyOn(integrity, "assertSqliteIntegrity");
  rejectSnapshot(agentPath, "No space for a full agent database snapshot");
  const onAgentInspection = vi.fn();
  await expect(
    fixture.ready(undefined, "gateway-startup", { onAgentInspection }),
  ).resolves.toBeUndefined();
  expect(onAgentInspection).toHaveBeenLastCalledWith(
    expect.objectContaining({ schemaSnapshotCount: 0, schemaProcessCount: 0 }),
  );
  expect(validate).not.toHaveBeenCalled();
  expect(fs.readFileSync(agentPath)).toEqual(before);
  expect(readSqliteDatabaseCleanClose(agentPath)).toBe(true);
});

it.each(["unchanged", "new WAL data", "new catalog"] as const)(
  "reuses the inspection process check at Gateway lock acquisition only for the unchanged store (%s)",
  async (change) => {
    const fixture = databaseFixture(tempDirs.make("state-startup-verification-"));
    const { path: pathname } = fixture.state();
    await closeOpenClawStateDatabaseAsync();
    fs.unlinkSync(`${pathname}.seal`);
    retireSqliteDatabaseAdmissionForPath(pathname);
    const onAgentInspection = vi.fn();
    const check = vi.spyOn(integrity, "assertSqliteIntegrity");
    await withAgentDatabaseStartupAdmission(async () => {
      await withLiveStateReads(() =>
        fixture.ready(undefined, "gateway-startup", { onAgentInspection }),
      );
      expect(onAgentInspection).toHaveBeenLastCalledWith(
        expect.objectContaining({ stateIntegrityCheckCount: 1, stateSealCount: 0 }),
      );
      using writer = change === "unchanged" ? undefined : openRawDatabase(pathname);
      if (change === "new WAL data") {
        writer?.exec(
          "PRAGMA wal_autocheckpoint=0; UPDATE schema_meta SET updated_at = updated_at + 1",
        );
      } else if (change === "new catalog") {
        writer?.exec(
          "CREATE TABLE startup_probe (id INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE)",
        );
      }
      const lock = await acquireGatewayLock({
        env: fixture.env,
        allowInTests: true,
        listenerMode: "foreground",
        port: 18789,
      });
      try {
        expect(lock).not.toBeNull();
        expect(check.mock.calls.filter(([, label]) => label === pathname).length).toBe(
          change === "unchanged" ? 0 : 1,
        );
      } finally {
        writer?.close();
        await lock?.release();
      }
    });
  },
);

it.each(["unchanged", "first-use update ledger", "drifted update ledger"] as const)(
  "settles shared-state sealing after draining a reader (%s)",
  async (change) => {
    const fixture = databaseFixture(tempDirs.make("state-shutdown-seal-"));
    const lock = await acquireGatewayLock({
      env: fixture.env,
      allowInTests: true,
      listenerMode: "foreground",
      port: 18789,
    });
    expect(lock).not.toBeNull();
    const { path: pathname } = fixture.state();
    lock?.markListening?.();
    if (change !== "unchanged") {
      using updater = openRawDatabase(pathname);
      updater.exec(
        change === "first-use update ledger"
          ? updateRunLedgerSchema
          : updateRunLedgerSchema.replace(
              "created_at_ms DESC, run_id",
              "updated_at_ms DESC, run_id",
            ),
      );
    }
    using reader = openRawDatabase(pathname, { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT * FROM state_leases").all();
    const unregister = registerOpenClawStateDatabaseAsyncResource({
      async close() {
        reader.close();
        unregister();
      },
    });
    const check = vi.spyOn(integrity, "assertSqliteIntegrity");
    try {
      await lock?.release();
    } finally {
      unregister();
    }
    retireSqliteDatabaseAdmissionForPath(pathname);
    if (change === "drifted update ledger") {
      expect(readSqliteDatabaseCleanClose(pathname)).toBe(false);
      return;
    }
    const onAgentInspection = vi.fn();
    await withLiveStateReads(() =>
      fixture.ready(undefined, "gateway-startup", { onAgentInspection }),
    );
    expect(onAgentInspection).toHaveBeenLastCalledWith(
      expect.objectContaining({ stateIntegrityCheckCount: 0, stateSealCount: 1 }),
    );
    expect(check.mock.calls.filter(([, label]) => label === pathname).length).toBe(0);
  },
);

it.each([
  "additive",
  "unknown schema",
  "wrong catalog",
  "quick",
  "foreign",
  "damaged",
  "missing",
  "written",
] as const)("checks shared-state integrity when required by the %s receipt", async (mode) => {
  const fixture = databaseFixture(tempDirs.make("state-startup-additive-"));
  const { path: pathname } = fixture.state();
  await closeOpenClawStateDatabaseAsync();
  const seal = readSqliteCleanCloseSeal(pathname, fs.statSync(pathname, { bigint: true }))!;
  const previousSchema = "c281e6de1865a9b080106e1b661adfdcab22b2b99c1c2ceacd7fccd9328708fd";
  const runtime = sqliteDatabaseSealSchemaFor("state")!;
  {
    using old = openRawDatabase(pathname);
    old.exec(`
        DROP INDEX idx_subagent_runs_maintenance_protected;
        ALTER TABLE subagent_runs DROP COLUMN maintenance_protected;
      `);
    const cookie = old.prepare("PRAGMA schema_version").get()!.schema_version;
    const oldTable = old
      .prepare("SELECT sql FROM sqlite_schema WHERE name='subagent_runs'")
      .get()!.sql;
    const facts = JSON.parse(String(seal.facts), (_key, value) => {
      if (value?.tableSql) {
        value.schemaVersion = mode === "wrong catalog" ? Number(cookie) - 1 : cookie;
      }
      if (value?.sealType === "map" && Array.isArray(value.entries)) {
        value.entries = value.entries.map(([name, sql]: [string, string]) => [
          name,
          name === "subagent_runs" ? oldTable : sql,
        ]);
      }
      return value;
    });
    seal.facts = JSON.stringify(facts).replace(
      '"sqlite.full-verification"',
      mode === "quick" ? '"sqlite.quick-verification"' : '"sqlite.full-verification"',
    );
  }
  const foreignPath = path.join(fixture.dir, "foreign.sqlite");
  if (mode === "foreign") {
    fs.copyFileSync(pathname, foreignPath);
  }
  expect(
    writeSqliteCleanCloseSeal(
      pathname,
      seal.schemaIdentity,
      fs.statSync(mode === "foreign" ? foreignPath : pathname, { bigint: true }),
      {
        ...seal,
        identity: {
          ...runtime.identity,
          schema: mode === "unknown schema" ? "unknown" : previousSchema,
        },
      },
    ),
  ).toBe(true);
  if (mode === "damaged") {
    fs.appendFileSync(`${pathname}.seal`, "invalid");
  } else if (mode === "missing") {
    fs.unlinkSync(`${pathname}.seal`);
  } else if (mode === "written") {
    using unclean = openRawDatabase(pathname);
    unclean.exec("CREATE TABLE unsealed_mutation (id INTEGER)");
  }
  retireSqliteDatabaseAdmissionForPath(pathname);
  const onAgentInspection = vi.fn();
  await withLiveStateReads(() =>
    fixture.ready(undefined, "gateway-startup", { onAgentInspection }),
  );
  expect(onAgentInspection).toHaveBeenLastCalledWith(
    expect.objectContaining({ stateIntegrityCheckCount: mode === "additive" ? 0 : 1 }),
  );
  if (mode === "additive") {
    const validate = vi.spyOn(integrity, "assertSqliteIntegrity");
    const state = fixture.state();
    runOpenClawStateWriteTransaction(
      (database) =>
        writeSubagentRunValuesInDatabase(
          database,
          [
            {
              run_id: "after-update",
              child_session_key: "agent:main:child",
              requester_session_key: "agent:main:main",
              requester_store_path: null,
              controller_session_key: null,
              controller_store_path: null,
              created_at: 1,
              payload_json: "{}",
              maintenance_protected: 1,
            },
          ],
          [],
        ),
      { database: state, env: fixture.env },
    );
    expect(state.db.prepare("SELECT maintenance_protected FROM subagent_runs").all()).toEqual([
      { maintenance_protected: 1 },
    ]);
    expect(validate).not.toHaveBeenCalled();
  }
});

it("checks an unsealed closed WAL agent at live startup without a private copy", async () => {
  const fixture = databaseFixture(tempDirs.make("openclaw-live-closed-wal-"));
  const { path: agentPath } = fixture.agent();
  closeDatabases();
  const mutation = openRawDatabase(agentPath);
  mutation.exec(`
    CREATE TABLE integrity_probe_parent(id INTEGER PRIMARY KEY);
    CREATE TABLE integrity_probe_child(parent_id INTEGER REFERENCES integrity_probe_parent(id));
  `);
  mutation.close();
  retireSqliteDatabaseAdmissionForPath(agentPath);
  expect(readSqliteDatabaseCleanClose(agentPath)).toBe(false);
  expectFiles([`${agentPath}-wal`, `${agentPath}-shm`], false);
  const snapshot = rejectSnapshot(agentPath, "No space for a full agent database snapshot");
  const onAgentInspection = vi.fn();
  await expect(
    withLiveStateReads(() => fixture.ready(undefined, "gateway-startup", { onAgentInspection })),
  ).resolves.toBeUndefined();
  expect(onAgentInspection).toHaveBeenLastCalledWith(
    expect.objectContaining({ schemaSnapshotCount: 0 }),
  );
  const corrupt = openRawDatabase(agentPath);
  corrupt.exec("PRAGMA foreign_keys = OFF; INSERT INTO integrity_probe_child VALUES (42);");
  corrupt.close();
  await expect(withLiveStateReads(() => fixture.ready())).rejects.toMatchObject({
    name: "SqliteIntegrityError",
    message: expect.stringContaining(`foreign_key_check failed for ${agentPath}`),
  });
  expect(snapshot.mock.calls.filter(([pathname]) => pathname === agentPath)).toEqual([]);
});

it("admits every previously sealed same-version agent before transcript readers run", async () => {
  const fixture = databaseFixture(tempDirs.make("startup-additive-seal-"));
  const { env } = fixture;
  const ids = ["claude", "codex", "openclaw", "node-livetest", "roboclaw-x"];
  const agents = ids.map((agentId) => ({ agentId, path: fixture.agent(agentId).path }));
  closeDatabases();
  for (const agent of agents) {
    const identity = sqliteDatabaseSealSchemaFor("agent")!.schemaIdentity;
    const seal = readSqliteCleanCloseSeal(agent.path, fs.statSync(agent.path, { bigint: true }))!;
    expect(seal).toBeDefined();
    revokeSqliteDatabaseAdmissionsForPath(agent.path);
    const old = new (requireNodeSqlite().DatabaseSync)(agent.path);
    old.exec(`
      ALTER TABLE session_windows DROP COLUMN row_transcript_json;
      ALTER TABLE session_windows DROP COLUMN row_transcript_updated_at;
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    const tableSql = old
      .prepare("SELECT sql FROM sqlite_schema WHERE name='session_windows'")
      .get()!.sql;
    const schemaVersion = old.prepare("PRAGMA schema_version").get()!.schema_version;
    old.close();
    retireSqliteDatabaseAdmissionForPath(agent.path);
    const facts = JSON.parse(String(seal.facts), (key, value) => {
      if (key === "tableSql" && value?.sealType === "map") {
        value.entries = value.entries.map(([name, sql]: [string, string]) => [
          name,
          name === "session_windows" ? tableSql : sql,
        ]);
      }
      if (value?.tableSql) {
        value.schemaVersion = schemaVersion;
      }
      return value;
    });
    expect(
      writeSqliteCleanCloseSeal(agent.path, identity, fs.statSync(agent.path, { bigint: true }), {
        verifiedAt: seal.verifiedAt,
        facts: JSON.stringify(facts),
      }),
    ).toBe(true);
    expect(() => withFreshOpenClawAgentDatabaseReadOnly(transcriptRows, { ...agent, env })).toThrow(
      "requires writable startup admission before session reads",
    );
    expect(readSqliteDatabaseCleanClose(agent.path)).toBe(false);
  }
  const config = agentConfig(ids, "claude");
  await withAgentDatabaseStartupAdmission(async (admission) => {
    await expect(fixture.ready(config)).resolves.toBeUndefined();
    const owner = admission.adopt();
    try {
      for (const { agentId } of agents) {
        expect(readAgentDatabaseAdmissionRefusal(agentId, { env })?.code).toBe(
          "agent-database-inspection-pending",
        );
      }
      admission.activate({
        isCurrent: () => true,
        preparationReady: Promise.resolve(),
        openAgent: async ({ agentId, paths, assertCurrent }) => {
          for (const pathname of paths) {
            await withOpenClawAgentDatabaseAsync(
              { agentId, path: pathname, env },
              () => {},
              assertCurrent,
            );
          }
        },
        migrateAgent: async ({ agentId, paths }) => {
          for (const pathname of paths) {
            expect(
              withFreshOpenClawAgentDatabaseReadOnly(transcriptRows, {
                agentId,
                path: pathname,
                env,
              }),
            ).toEqual({ found: true, value: [] });
          }
        },
        publishAgent: async () => {},
      });
      await admission.pendingPreparation;
      for (const { agentId } of agents) {
        expect(readAgentDatabaseAdmissionRefusal(agentId, { env })).toBeUndefined();
      }
    } finally {
      await owner.stop();
    }
  });
});

it("prioritizes newer schema refusal over missing same-version reader columns", () => {
  const fixture = databaseFixture(tempDirs.make("startup-newer-additive-"));
  const agent = fixture.agent();
  closeDatabases();
  revokeSqliteDatabaseAdmissionsForPath(agent.path);
  using writer = new (requireNodeSqlite().DatabaseSync)(agent.path);
  const version = Number(writer.prepare("PRAGMA user_version").get()!.user_version);
  writer.exec(
    `ALTER TABLE session_windows DROP COLUMN row_transcript_json; PRAGMA user_version=${version + 1};`,
  );
  expect(() =>
    openOpenClawAgentDatabaseReadOnly({ agentId: "main", path: agent.path, env: fixture.env }),
  ).toThrow(/newer schema version/iu);
});

it("reads a replacement database's committed WAL after loading the old clean seal", async () => {
  const fixture = databaseFixture(tempDirs.make("openclaw-startup-replaced-seal-"));
  const { path: statePath } = fixture.state();
  await closeOpenClawStateDatabaseAsync();
  const replacementPath = `${statePath}.replacement`;
  const archivedPath = `${statePath}.previous`;
  const sqlite = requireNodeSqlite();
  {
    using source = openRawDatabase(statePath, { readOnly: true });
    await sqlite.backup(source, replacementPath);
  }
  expect(readSqliteDatabaseCleanClose(statePath)).toBe(true);

  for (const file of resolveSqliteDatabaseFilePaths(statePath)) {
    if (fs.existsSync(file)) {
      fs.renameSync(file, `${archivedPath}${file.slice(statePath.length)}`);
    }
  }
  for (const file of resolveSqliteDatabaseFilePaths(replacementPath)) {
    if (fs.existsSync(file)) {
      fs.renameSync(file, `${statePath}${file.slice(replacementPath.length)}`);
    }
  }

  using replacement = openRawDatabase(statePath);
  replacement.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      PRAGMA user_version=${supportedVersions.state + 1};
    `);
  expect(fs.statSync(`${statePath}-wal`).size).toBeGreaterThan(0);

  await expect(fixture.ready()).rejects.toMatchObject({
    name: "OpenClawDatabaseSchemaPreflightError",
    incompatibleDatabases: [
      expect.objectContaining({
        kind: "state",
        path: statePath,
        foundVersion: supportedVersions.state + 1,
        supportedVersion: supportedVersions.state,
      }),
    ],
  });
});

it.each(["DELETE", "WAL", "closed WAL"])(
  "freshly checks startup integrity off the main thread and preserves %s agent source artifacts",
  async (mode) => {
    const stateDir = tempDirs.make("openclaw-startup-integrity-");
    const fixture = databaseFixture(stateDir);
    const agentPath = path.join(stateDir, "agents/main/agent/openclaw-agent.sqlite");
    fixture.agent("main", agentPath);
    closeDatabases();
    revokeSqliteDatabaseAdmissionsForPath(agentPath);
    const { DatabaseSync } = requireNodeSqlite();
    const writer = mode === "closed WAL" ? undefined : new DatabaseSync(agentPath);
    writer?.exec(`PRAGMA journal_mode=${mode}; PRAGMA wal_autocheckpoint=0;`);
    const prepare = snapshots.prepareSqliteReadOnlyLocation;
    vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation").mockImplementation((pathname, options) => {
      if (pathname === agentPath && mode !== "closed WAL") {
        throw new Error("No space for a full agent database snapshot");
      }
      return prepare(pathname, options);
    });
    const check = integrity.assertSqliteIntegrity;
    const mainThreadChecks: string[] = [];
    vi.spyOn(integrity, "assertSqliteIntegrity").mockImplementation((database, label) => {
      if (label === agentPath || label === fixture.statePath) {
        mainThreadChecks.push(label);
      }
      return check(database, label);
    });
    try {
      for (const damaged of [false, true]) {
        if (damaged) {
          const mutation = writer ?? new DatabaseSync(agentPath);
          try {
            mutation.exec(
              `PRAGMA foreign_keys = OFF; CREATE TABLE integrity_probe_parent(id INTEGER ${mode === "DELETE" ? "" : "PRIMARY KEY"}); CREATE TABLE integrity_probe_child(parent_id INTEGER REFERENCES integrity_probe_parent(id)); INSERT INTO integrity_probe_child VALUES (42);`,
            );
          } finally {
            if (!writer) {
              mutation.close();
            }
          }
        }
        const before = snapshotPreflightSourceManifest(
          stateDir,
          mode === "WAL" ? agentPath : undefined,
        );
        const readiness = fixture.ready();
        if (damaged) {
          await expect(readiness).rejects.toMatchObject({
            name: "SqliteIntegrityError",
            message: expect.stringContaining(`foreign_key_check failed for ${agentPath}`),
            ...(mode === "DELETE"
              ? {
                  cause: {
                    code: "ERR_SQLITE_ERROR",
                    errcode: 1,
                    message: expect.stringContaining("foreign key mismatch"),
                  },
                }
              : {}),
          });
        } else {
          await expect(readiness).resolves.toBeUndefined();
        }
        expect(mainThreadChecks).toEqual([]);
        expectLiveReadSourceManifest(
          stateDir,
          before,
          fixture.statePath,
          mode === "WAL" ? agentPath : undefined,
        );
      }
    } finally {
      writer?.close();
    }
  },
);

it("isolates a corrupt foreign secondary before reporting its integrity failure", async () => {
  const fixture = databaseFixture(tempDirs.make("openclaw-startup-foreign-"));
  const agentPath = fixture.agent("worker").path;
  closeDatabases();
  using writer = openRawDatabase(agentPath);
  writer.exec(
    "PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=OFF; UPDATE schema_meta SET agent_id='foreign'; CREATE TABLE probe_parent(id INTEGER PRIMARY KEY); CREATE TABLE probe_child(parent_id REFERENCES probe_parent(id)); INSERT INTO probe_child VALUES (42);",
  );
  await expect(fixture.ready(agentConfig(["main", "worker"], "main"))).resolves.toBeUndefined();
  expect(readAgentDatabaseAdmissionRefusal("worker", { env: fixture.env })).toMatchObject({
    embeddedOwnerId: "foreign",
  });
});

it("names the failing state database when startup admission hits a corrupted store", async () => {
  const fixture = databaseFixture(tempDirs.make("startup-state-corruption-"));
  fixture.state();
  closeDatabases();
  fs.writeFileSync(fixture.statePath, "corrupted store bytes");
  const admission = fixture.ready({}, "gateway-startup");
  await expect(admission).rejects.toMatchObject({
    code: "ERR_SQLITE_ERROR",
    message: expect.stringContaining(fixture.statePath),
  });
  await expect(admission).rejects.toThrow(/not a database|disk image is malformed/iu);
});

function denyRegistryRead(sqlite: ReturnType<typeof requireNodeSqlite>) {
  const { DatabaseSync, constants } = sqlite;
  // oxlint-disable-next-line typescript/unbound-method -- Every call supplies the intercepted database receiver.
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (!/from "agent_databases"/iu.test(sql)) {
      return prepare.call(this, sql);
    }
    this.setAuthorizer((action, table) =>
      action === constants.SQLITE_READ && table === "agent_databases"
        ? constants.SQLITE_DENY
        : constants.SQLITE_OK,
    );
    try {
      return prepare.call(this, sql);
    } finally {
      this.setAuthorizer(null);
    }
  };
  return () => {
    DatabaseSync.prototype.prepare = prepare;
  };
}

it.each(["gateway-startup", "doctor"] as const)(
  "preserves the native registry-read failure during %s",
  async (operation) => {
    const fixture = databaseFixture(tempDirs.make("startup-registry-failure-"));
    fixture.state();
    closeDatabases();
    const preload = path.join(fixture.dir, "deny-registry.cjs");
    fs.writeFileSync(preload, "(" + denyRegistryRead.toString() + ")(require('node:sqlite'));");
    for (const [key, value] of Object.entries(sqliteWorkerPreloadEnv(preload))) {
      vi.stubEnv(key, value);
    }
    const restore = denyRegistryRead(requireNodeSqlite());
    try {
      const failure = {
        code: "ERR_SQLITE_ERROR",
        message: expect.stringContaining("prohibited"),
      };
      const admission = operation === "doctor" ? fixture.doctor() : fixture.ready({});
      if (operation === "doctor") {
        await expect(admission).rejects.toMatchObject({
          message: expect.stringContaining("Doctor could not complete repair"),
          cause: { errors: [expect.objectContaining(failure)] },
        });
      } else {
        await expect(admission).rejects.toMatchObject(failure);
        await expect(admission).rejects.toMatchObject({
          message: expect.stringContaining(fixture.statePath),
        });
      }
    } finally {
      restore();
      vi.unstubAllEnvs();
    }
  },
);
