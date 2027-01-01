import { AsyncResource } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { upsertSessionEntryCore as upsertEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { createSessionSqliteMigrationRun } from "../infra/session-sqlite-migration-manifest.js";
import {
  readOnlySqliteValidationSnapshot,
  resolveTargetSqlitePath,
} from "../infra/session-sqlite-migration-readers.js";
import { installSqliteFtsTokenizerMismatch } from "../infra/sqlite-index-corruption.test-support.js";
import { readAgentDatabaseDeletionSnapshot } from "../state/agent-deletion-journal.read.js";
import {
  AGENT_DATABASE_MAINTENANCE_LEASE,
  claimOpenClawAgentDatabaseLease,
  releaseOpenClawAgentDatabaseLease,
} from "../state/openclaw-agent-db-lease.js";
import {
  closeOpenClawAgentDatabasesForTest as closeAgentHandles,
  openOpenClawAgentDatabase as openAgentDatabase,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  resolveOpenClawAgentSqlitePath as resolveAgentPath,
} from "../state/openclaw-agent-db.js";
import { withoutAgentMemberAccess } from "../state/openclaw-agent-member-access-schema.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import {
  readPersistedQuarantineRow as readQuarantine,
  seedOpenClawDatabaseQuarantine as seedQuarantine,
} from "../state/openclaw-quarantine-store.test-support.js";
import {
  closeOpenClawStateDatabaseForTest as closeStateHandles,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { seedVersion } from "../state/schema-migration.test-support.js";
import { recoverDoctorSessionSqliteTargets } from "./doctor-session-sqlite-recover-report.js";
import { createDoctorSessionSqliteTargetReport } from "./doctor-session-sqlite-types.js";
import { runDoctorSessionSqlite } from "./doctor-session-sqlite.js";
import { sessionSqlFixture } from "./doctor-session-sqlite.sql.test-support.js";
import {
  importLegacyStore,
  useDoctorSessionSqliteTestFixture,
  readMigrationManifest,
} from "./doctor-session-sqlite.test-support.js";

const { createLegacyStore, createImportedStoreForCompaction, autoCleanupTempDirs } =
  useDoctorSessionSqliteTestFixture();

function runStore(
  store: Parameters<typeof importLegacyStore>[0],
  mode: "compact" | "recover" = "compact",
) {
  return runDoctorSessionSqlite({ env: store.env, mode, store: store.storePath });
}
function quarantine(
  store: Parameters<typeof importLegacyStore>[0],
  databasePath: string,
  reason: string,
) {
  seedQuarantine({ env: store.env, kind: "agent", path: databasePath, reason });
}
function expectIssue(
  report: Awaited<ReturnType<typeof runDoctorSessionSqlite>>,
  message: RegExp,
  code = "sqlite_compact_failed",
  exact = true,
) {
  const issue = expect.objectContaining({ code, message: expect.stringMatching(message) });
  expect(report.targets[0]?.issues).toEqual(exact ? [issue] : expect.arrayContaining([issue]));
}

function openSqlite(sqlitePath: string, readOnly = false) {
  return new (nodeSqlite.requireNodeSqlite().DatabaseSync)(sqlitePath, { readOnly });
}

function expectDatabase(
  sqlitePath: string,
  rows: Record<string, unknown>,
  columns: Record<string, unknown> = {},
) {
  using database = openSqlite(sqlitePath, true);
  for (const [query, expected] of Object.entries(rows)) {
    expect(database.prepare(query).all()).toEqual(expected);
  }
  for (const [table, expected] of Object.entries(columns)) {
    const names = database
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
    expect(names).toEqual(expected);
  }
}

function emptyStores(agentIds = ["main"], secretPath = "") {
  const tempDir = autoCleanupTempDirs.make("openclaw-doctor-session-sqlite-");
  const stateDir = path.join(tempDir, secretPath, "state");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  for (const agentId of agentIds) {
    const sessionsDir = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, "sessions.json"), "{}\n", { mode: 0o600 });
  }
  const firstAgent = expectDefined(agentIds[0], "first fixture agent");
  const storePath = path.join(stateDir, "agents", firstAgent, "sessions", "sessions.json");
  return { env, storePath };
}

function seedSession(env: NodeJS.ProcessEnv, storePath: string, sessionId = "session-1") {
  return upsertEntry(
    { agentId: "main", env, sessionKey: "agent:main:main", storePath },
    { sessionId, updatedAt: 1 },
  );
}

function setSchemaVersions(sqlitePath: string, user: number, metadata: number) {
  using db = openSqlite(sqlitePath);
  db.exec(`PRAGMA user_version = ${user};`);
  sessionSqlFixture(
    db,
  )`UPDATE schema_meta SET schema_version = ${metadata}, min_reader = NULL WHERE meta_key = 'primary'`.run();
}

function failureMarkdown(report: Awaited<ReturnType<typeof runDoctorSessionSqlite>>) {
  const file = expectDefined(report.migrationRun?.failureReportMarkdownPath, "failure report");
  return fs.readFileSync(file, "utf8");
}

it.each(["NONE", "INCREMENTAL"] as const)(
  "finalizes imports from auto_vacuum=%s without unnecessary repacking",
  async (autoVacuum) => {
    const { sqlitePath, store } = await createImportedStoreForCompaction();
    fs.writeFileSync(store.storePath, "{}\n");
    const freelistBefore = (() => {
      using database = nodeSqlite.openNodeSqliteDatabase(sqlitePath);
      const sql = sessionSqlFixture(database);
      database.exec(`PRAGMA auto_vacuum = ${autoVacuum}; VACUUM;
          CREATE TABLE cleanup_payload (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE cleanup_discard (body BLOB);
          BEGIN;`);
      const insert = sql`INSERT INTO cleanup_payload VALUES (?, ?)`;
      for (let index = 0; index < 1000; index++) {
        insert.run(index, "x".repeat(1000));
      }
      database.exec(`COMMIT; UPDATE cleanup_payload SET body = 'keep';
          INSERT INTO cleanup_discard VALUES (zeroblob(1048576));
          DELETE FROM cleanup_discard; PRAGMA wal_checkpoint(TRUNCATE);`);
      return Number(sql`PRAGMA freelist_count`.get()?.freelist_count);
    })();
    const imported = await importLegacyStore(store);
    expect(imported.totals.issues).toBe(0);
    const cleanup = expectDefined(imported.targets[0]?.compact, "import cleanup");
    expect(cleanup).toMatchObject({ freelistAfterPages: 0, skipped: false });
    expect(freelistBefore).toBeGreaterThan(0);
    expect(cleanup.freelistBeforePages).toBeGreaterThan(0);
    expect(cleanup.reclaimedBytes).toBeGreaterThan(0);
    quarantine(store, sqlitePath, "corrupt index");
    const externalStorePath = path.join(store.tempDir, "external-sessions.json");
    if (process.platform !== "win32") {
      fs.writeFileSync(store.storePath, "{}\n", { mode: 0o600 });
      fs.linkSync(store.storePath, externalStorePath);
      fs.chmodSync(sqlitePath, 0o666);
    }
    const compacted = await runStore(store);
    expect(compacted.totals.issues).toBe(0);
    const packed = expectDefined(compacted.targets[0]?.compact, "explicit compaction");
    expect(packed).toMatchObject({ freelistAfterPages: 0, skipped: false });
    if (autoVacuum === "NONE") {
      expect(packed.dbSizeAfterBytes).toBe(cleanup.dbSizeAfterBytes);
    } else {
      expect(packed.dbSizeAfterBytes).toBeLessThan(cleanup.dbSizeAfterBytes);
      expect(compacted.totals.reclaimedBytes).toBeGreaterThan(0);
    }
    expectDatabase(sqlitePath, {
      "PRAGMA auto_vacuum": [{ auto_vacuum: 2 }],
      "PRAGMA integrity_check": [{ integrity_check: "ok" }],
      "PRAGMA foreign_key_check": [],
      "SELECT id, body FROM cleanup_payload ORDER BY id": Array.from({ length: 1000 }, (_, id) => ({
        id,
        body: "keep",
      })),
    });
    expect(readQuarantine(sqlitePath, { env: store.env })).toBeUndefined();
    if (process.platform !== "win32") {
      expect(fs.statSync(sqlitePath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(externalStorePath).nlink).toBe(2);
      expect(fs.readFileSync(externalStorePath, "utf8")).toBe("{}\n");
    }
    expect(openAgentDatabase({ agentId: "main", env: store.env }).db.isOpen).toBe(true);
  },
);

it("preserves the typed maintenance cause when import finalization fails", async () => {
  const store = createLegacyStore();
  fs.writeFileSync(store.storePath, "{}\n");
  openAgentDatabase({ agentId: "main", env: store.env });
  closeAgentHandles();
  closeStateHandles();
  const openDatabase = nodeSqlite.openNodeSqliteDatabase;
  const sharedPath = resolveOpenClawStateSqlitePath(store.env);
  const sharedFileUri = nodeSqlite.resolveExistingSqliteFileUri(sharedPath);
  using spy = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  spy.mockImplementation((file, options) => {
    if ((file === sharedPath || file === sharedFileUri) && !options?.readOnly) {
      throw Object.assign(new Error("fixture lease storage failure"), { code: "SQLITE_IOERR" });
    }
    return openDatabase(file, options);
  });
  const report = await importLegacyStore(store);
  expectIssue(report, /fixture lease storage failure \| SQLITE_IOERR/u, undefined, false);
  expect(fs.readFileSync(store.storePath, "utf8")).toBe("{}\n");
  expect(failureMarkdown(report)).toContain("fixture lease storage failure | SQLITE_IOERR");
});

it("refuses compaction while this process owns an open agent database handle", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  openAgentDatabase({ agentId: "main", env: store.env, path: sqlitePath });
  expectIssue(await runStore(store), /already open in this process/iu);
});

it("rejects wrong schema role before compaction", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  {
    using db = openSqlite(sqlitePath);
    db.exec("UPDATE schema_meta SET role = 'global' WHERE meta_key = 'primary'");
  }
  expectIssue(await runStore(store), /schema role global.*expected agent/iu, undefined, false);
});
it.each([false, true])(
  "compacts and repairs canonical indexes in place (shared store: %s)",
  async (shared) => {
    const { sqlitePath, store } = await createImportedStoreForCompaction(shared);
    const selection = {
      env: store.env,
      store: store.storePath,
      ...(shared ? { agent: "beta" } : {}),
    };
    const compact = await runDoctorSessionSqlite({ ...selection, mode: "compact" });
    expect(compact.totals.issues).toBe(0);
    expect(compact.targets[0]?.compact?.skipped).toBe(false);
    createCanonicalCacheIndexDrift(sqlitePath);
    quarantine(store, sqlitePath, "canonical cache index drift");
    const report = await runDoctorSessionSqlite({ ...selection, mode: "recover" });
    expect(report.totals.issues).toBe(0);
    expect(report.targets[0]?.corruptRecovery).toBeUndefined();
    expect(fs.existsSync(sqlitePath)).toBe(true);
    expect(readQuarantine(sqlitePath, { env: store.env })).toBeUndefined();
    expectDatabase(sqlitePath, {
      "PRAGMA integrity_check": [{ integrity_check: "ok" }],
      "SELECT value_json FROM cache_entries WHERE scope = 'doctor' AND key = 'canonical-index'": [
        { value_json: '{"ok":true}' },
      ],
    });
    expect(
      openAgentDatabase({ agentId: shared ? "alpha" : "main", env: store.env, path: sqlitePath }).db
        .isOpen,
    ).toBe(true);
  },
);

it("fences quarantine clearing and later recovery targets after an awaited repair loses maintenance", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  createCanonicalCacheIndexDrift(sqlitePath);
  const laterPath = resolveAgentPath({ agentId: "later", env: store.env });
  fs.mkdirSync(path.dirname(laterPath), { recursive: true });
  const laterBytes = Buffer.from("synthetic corrupt database\n");
  fs.writeFileSync(laterPath, laterBytes, { mode: 0o600 });
  for (const databasePath of [sqlitePath, laterPath]) {
    quarantine(store, databasePath, "synthetic recovery quarantine");
  }
  const quarantineBefore = [sqlitePath, laterPath].map((databasePath) =>
    readQuarantine(databasePath, { env: store.env }),
  );
  const agentMaintenance = await import("../state/openclaw-agent-db-maintenance.js");
  const migrate = agentMaintenance.migrateOpenClawAgentDatabaseForMaintenance;
  const claimCompetingLease = AsyncResource.bind(claimOpenClawAgentDatabaseLease);
  let competingLeaseId: string | undefined;
  const repair = vi
    .spyOn(agentMaintenance, "migrateOpenClawAgentDatabaseForMaintenance")
    .mockImplementationOnce(async (options, maintenance) => {
      const maintained = await migrate(options, maintenance);
      const removed = openOpenClawStateDatabase({ env: store.env })
        .db.prepare("DELETE FROM state_leases WHERE scope = ? AND lease_key = ?")
        .run(AGENT_DATABASE_MAINTENANCE_LEASE.scope, AGENT_DATABASE_MAINTENANCE_LEASE.key);
      expect(removed.changes).toBe(1);
      competingLeaseId = claimCompetingLease({
        agentId: "later",
        path: laterPath,
        env: store.env,
      });
      return maintained;
    });
  try {
    await expect(
      recoverDoctorSessionSqliteTargets({
        env: store.env,
        targets: [
          { agentId: "main", storePath: sqlitePath },
          { agentId: "later", storePath: laterPath },
        ],
        validateTarget: async () => {
          throw new Error("Expected direct recovery without a failed migration manifest");
        },
      }),
    ).rejects.toThrow(/maintenance lease.*was lost/iu);
    expect(competingLeaseId).toBeDefined();
    expect(
      [sqlitePath, laterPath].map((databasePath) =>
        readQuarantine(databasePath, { env: store.env }),
      ),
    ).toEqual(quarantineBefore);
    expect(fs.readFileSync(laterPath)).toEqual(laterBytes);
    expect(fs.readdirSync(path.dirname(laterPath)).some((name) => name.includes(".corrupt-"))).toBe(
      false,
    );
  } finally {
    repair.mockRestore();
    if (competingLeaseId) {
      releaseOpenClawAgentDatabaseLease(competingLeaseId, { env: store.env });
    }
  }
});

it.each(["newer schema", "mismatched older schema", "orphaned row"] as const)(
  "keeps canonical-index repair failures in place after %s",
  async (failure) => {
    const { sqlitePath, store } = await createImportedStoreForCompaction();
    createCanonicalCacheIndexDrift(sqlitePath);
    if (failure === "orphaned row") {
      insertOrphanedSnapshot(sqlitePath);
    } else {
      const version = failure === "newer schema" ? OPENCLAW_AGENT_SCHEMA_VERSION + 1 : 1;
      setSchemaVersions(sqlitePath, version, failure === "newer schema" ? version : 2);
    }
    const before = fs.readFileSync(sqlitePath);
    const report = await runStore(store, "recover");
    expect(report.targets[0]?.issues).toMatchObject([{ code: "sqlite_recovery_inspect_failed" }]);
    expect(report.targets[0]?.corruptRecovery).toBeUndefined();
    expect(fs.readFileSync(sqlitePath)).toEqual(before);
    const entries = fs.readdirSync(path.dirname(sqlitePath));
    expect(entries.some((entry) => entry.includes(".corrupt-"))).toBe(false);
    expect(entries.some((entry) => entry.startsWith("openclaw-index-recovery-"))).toBe(
      failure === "orphaned row",
    );
  },
);

it.each([
  ["wrong # of entries in", loseLastCell],
  ["rowid not at end-of-record for row 2 of", shortenLastCell],
] as const)("rebuilds a damaged index page in place (%s index)", async (finding, damage) => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  seedCacheEntries(sqlitePath);
  damagePage(sqlitePath, "idx_agent_cache_updated", damage);
  quarantine(store, sqlitePath, "damaged page");
  {
    using database = openSqlite(sqlitePath, true);
    const findings = JSON.stringify(database.prepare("PRAGMA integrity_check").all());
    expect(findings).toContain("Fragmentation of ");
    expect(findings).toContain(`${finding} index idx_agent_cache_updated`);
  }

  using copies = traceRecoveryCopies();
  const report = await runStore(store, "recover");

  expect(copies.steps.slice(0, 2)).toEqual(["scan", "rebuild"]);
  expect(report.targets[0]?.issues).toEqual([]);
  expect(report.targets[0]?.corruptRecovery).toBeUndefined();
  expect(readQuarantine(sqlitePath, { env: store.env })).toBeUndefined();
  expectDatabase(sqlitePath, {
    "PRAGMA integrity_check": [{ integrity_check: "ok" }],
    "SELECT key, value_json FROM cache_entries NOT INDEXED ORDER BY key": [
      { key: "a", value_json: "1" },
      { key: "b", value_json: "2" },
    ],
  });
});

const newerVersion = OPENCLAW_AGENT_SCHEMA_VERSION + 1;
it.each<[string, (file: string) => void, RegExp]>([
  ["a stale search index", staleTranscriptSearchIndex, /malformed inverted index/u],
  ["an orphaned row", insertOrphanedSnapshot, /foreign_key_check failed/u],
  [
    "another owner",
    (file) => updateSchemaMeta(file, "agent_id = 'other'"),
    /belongs to agent other/u,
  ],
  [
    "a newer schema",
    (file) => setSchemaVersions(file, newerVersion, newerVersion),
    /newer schema version/iu,
  ],
  ["disagreeing schema versions", (file) => setSchemaVersions(file, 1, 2), /Fragmentation of /u],
  [
    "a preview schema",
    createPreviewArchiveMarkerDatabase,
    /preview archive-marker schema 44 is unsupported/u,
  ],
])("leaves a damaged index page in place with %s", async (_state, change, message) => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  change(sqlitePath);
  seedCacheEntries(sqlitePath);
  damagePage(sqlitePath, "idx_agent_cache_updated", loseLastCell);
  await expectRecoveryRefusedInPlace(sqlitePath, store, message);
});

it.each(["mixed", "equal counts", "index only"])(
  "refuses before rebuilding when an index still refers to a missing row (%s)",
  async (damage) => {
    const { sqlitePath, store } = await createImportedStoreForCompaction();
    seedCacheEntries(sqlitePath);
    damagePage(sqlitePath, "cache_entries", (page) => {
      const first = page.readUInt16BE(8);
      page.writeUInt16BE(page.readUInt16BE(10), 8);
      loseLastCell(page);
      page.writeUInt16BE(first, 1);
      page.writeUInt16BE(0, first);
      page.writeUInt16BE(page.length - first, first + 2);
    });
    if (damage !== "index only") {
      damagePage(sqlitePath, "idx_agent_cache_updated", loseLastCell);
    }
    if (damage === "equal counts") {
      damagePage(sqlitePath, "sqlite_autoindex_cache_entries_1", (page) => {
        loseLastCell(page);
        page.writeUInt16BE(page.readUInt16BE(8), 5);
      });
    }
    using copies = traceRecoveryCopies();
    await expectRecoveryRefusedInPlace(
      sqlitePath,
      store,
      /restore a verified backup.*row may be missing/isu,
    );
    expect(copies.steps).toEqual(["scan"]);
  },
);

it("keeps the backup advice for a damaged table page that also leaves an index short", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  seedCacheEntries(sqlitePath);
  damagePage(sqlitePath, "cache_entries", loseLastCell);
  using copies = traceRecoveryCopies();
  const message = await expectRecoveryRefusedInPlace(
    sqlitePath,
    store,
    /original database stayed in place and was not repaired\. Keep it.*restore a verified backup\. .*Fragmentation of /su,
  );
  expect(message).not.toContain("doctor --fix");
  expect(copies.steps).toEqual(["scan"]);
});

it.each([
  ["PRAGMA integrity_check", "disk I/O error", 266],
  ["PRAGMA foreign_key_check", "disk I/O error", 266],
  ["PRAGMA integrity_check", "out of memory", 7],
])("leaves a healthy database in place when %s fails with %s", async (check, reason, errcode) => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  using copies = traceRecoveryCopies((sql) => {
    if (sql.startsWith(check)) {
      throw Object.assign(new Error(reason), { code: "ERR_SQLITE_ERROR", errcode });
    }
  });
  const message = await expectRecoveryRefusedInPlace(sqlitePath, store, new RegExp(reason, "u"));
  expect(message).toContain("could not finish processing a temporary copy");
  expect(message?.includes(`temporary folder ${os.tmpdir()}`)).toBe(errcode === 266);
  expect(copies.steps).toEqual(["scan"]);
});

it("leaves a readable database in place when its search table cannot be opened", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  {
    using database = openSqlite(sqlitePath);
    database.enableDefensive?.(false);
    database.exec("UPDATE session_transcript_fts_config SET v = 99 WHERE k = 'version'");
  }
  await expectRecoveryRefusedInPlace(sqlitePath, store, /invalid fts5 file format/u);
});

it.each([
  ["REINDEX", "database or disk is full", 13],
  ["PRAGMA integrity_check", "database or disk is full", 13],
  ["REINDEX", "out of memory", 7],
])(
  "skips live repair when %s on the trial copy fails with %s",
  async (failing, reason, errcode) => {
    const { sqlitePath, store } = await createImportedStoreForCompaction();
    seedCacheEntries(sqlitePath);
    damagePage(sqlitePath, "idx_agent_cache_updated", loseLastCell);
    using copies = traceRecoveryCopies((sql, steps) => {
      if (steps.includes("rebuild") && sql.startsWith(failing)) {
        throw Object.assign(new Error(reason), { code: "ERR_SQLITE_ERROR", errcode });
      }
    });
    const agentMaintenance = await import("../state/openclaw-agent-db-maintenance.js");
    using repair = vi.spyOn(agentMaintenance, "migrateOpenClawAgentDatabaseForMaintenance");
    const message = await expectRecoveryRefusedInPlace(
      sqlitePath,
      store,
      new RegExp(`original database stayed in place and was not repaired, but.*${reason}`, "u"),
    );
    expect(message?.includes(`temporary folder ${os.tmpdir()}`)).toBe(errcode === 13);
    expect(message).toContain("run the same command again");
    expect(message).not.toContain("backup");
    expect(copies.steps).toContain("rebuild");
    expect(repair).not.toHaveBeenCalled();
  },
);

it("explains a temporary folder too full for the first copy", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  createCanonicalCacheIndexDrift(sqlitePath);
  using spy = vi.spyOn(fs, "copyFileSync");
  spy.mockImplementation(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  const message = await expectRecoveryRefusedInPlace(
    sqlitePath,
    store,
    /original database stayed in place and was not repaired, but.*run the same command again.*ENOSPC/u,
  );
  expect(message).toContain(`temporary folder ${os.tmpdir()}`);
});

it.each(["store", "agent", "all"])("targets compact after final-copy ENOSPC (%s)", async (by) => {
  const { sqlitePath: importedPath, store } = await createImportedStoreForCompaction();
  const agentDir = path.join(store.stateDir, "beta's data");
  const agent = by === "store" ? "main" : "beta";
  const sqlitePath = by === "store" ? importedPath : path.join(agentDir, "openclaw-agent.sqlite");
  if (by !== "store") {
    openAgentDatabase({ agentId: agent, env: store.env, path: sqlitePath });
    closeAgentHandles();
  }
  seedCacheEntries(sqlitePath);
  damagePage(sqlitePath, "idx_agent_cache_updated", loseLastCell);
  quarantine(store, sqlitePath, "damaged page");
  const copyFile = fs.copyFileSync;
  let inspections = 0;
  using spy = vi.spyOn(fs, "copyFileSync");
  spy.mockImplementation((source, destination, mode) => {
    if (source === sqlitePath && ++inspections === 2) {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    copyFile(source, destination, mode);
  });
  const report =
    by === "store"
      ? await runStore(store, "recover")
      : await runDoctorSessionSqlite({
          cfg: { agents: { entries: { main: {}, beta: { agentDir } } } },
          env: store.env,
          mode: "recover",
          ...(by === "agent" ? { agent } : { allAgents: true }),
        });
  expect(inspections).toBe(2);
  const message = report.targets.find((target) => target.sqlitePath === sqlitePath)?.issues[0]
    ?.message;
  expect(message).toContain("finished and its full integrity check passed");
  expect(message).toContain(`temporary folder ${os.tmpdir()}`);
  expect(message).toContain("ENOSPC: no space left on device");
  const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
  expect(message).toContain(
    `doctor --session-sqlite compact --session-sqlite-store ${quote(sqlitePath)} --session-sqlite-agent ${quote(agent)}`,
  );
  expect(message).not.toMatch(/not repaired|doctor --fix/u);
  expect(readQuarantine(sqlitePath, { env: store.env })).toBeDefined();
  expectDatabase(sqlitePath, { "PRAGMA integrity_check": [{ integrity_check: "ok" }] });
  spy.mockRestore();
  const retry = await runDoctorSessionSqlite({
    env: store.env,
    mode: "compact",
    store: sqlitePath,
    agent,
  });
  expect(retry.totals.issues).toBe(0);
  expect(readQuarantine(sqlitePath, { env: store.env })).toBeUndefined();
});

it("reports the damage without another copy when live maintenance declines the database", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  setSchemaVersions(sqlitePath, 0, 0);
  seedCacheEntries(sqlitePath, 60);
  damagePage(sqlitePath, "idx_agent_cache_updated", (page) => page.writeUInt16BE(0, 3));
  using copyFile = vi.spyOn(fs, "copyFileSync");
  const message = await expectRecoveryRefusedInPlace(
    sqlitePath,
    store,
    /original database stayed in place and was not repaired\..*Fragmentation of /su,
  );
  expect(copyFile.mock.calls.filter(([source]) => source === sqlitePath)).toHaveLength(1);
  expect(message).toMatch(/row \d+ missing from index idx_agent_cache_updated.*… \[shortened\]$/su);
  expect(message?.length).toBeLessThan(1_500);
});

it("checks a finished repair without another trial rebuild", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  seedCacheEntries(sqlitePath);
  damagePage(sqlitePath, "idx_agent_cache_updated", loseLastCell);
  using copies = traceRecoveryCopies();
  const agentMaintenance = await import("../state/openclaw-agent-db-maintenance.js");
  using repair = vi.spyOn(agentMaintenance, "migrateOpenClawAgentDatabaseForMaintenance");
  repair.mockResolvedValue(true);
  await expectRecoveryRefusedInPlace(sqlitePath, store, /Fragmentation of /u);
  expect(copies.steps).toEqual(["scan", "rebuild", "scan", "scan"]);
});

it("validates the trusted SQLite override when recovering a migration manifest", async () => {
  const store = createLegacyStore();
  const target = {
    agentId: "main",
    sqlitePath: path.join(store.stateDir, "migration-target.sqlite"),
    storePath: store.storePath,
  };
  await seedSession(store.env, target.sqlitePath);
  const run = createSessionSqliteMigrationRun(store.env, [target]);
  const report = await recoverDoctorSessionSqliteTargets({
    env: store.env,
    targets: [target],
    validateTarget: async (selected) => {
      const validation = readOnlySqliteValidationSnapshot(selected);
      if (!validation.ok) {
        throw validation.error;
      }
      return createDoctorSessionSqliteTargetReport({
        ...selected,
        sqlitePath: resolveTargetSqlitePath(selected),
        validatedEntries: validation.snapshot.sessionIdsBySessionKey.size,
      });
    },
  });
  expect(report).toMatchObject({
    migrationRun: { manifestPath: run.manifestPath },
    targets: [{ sqlitePath: target.sqlitePath }],
    totals: { validatedEntries: 1 },
  });
});

it("rejects stale secondary indexes before compacting and quarantines them in recovery", async () => {
  const { sqlitePath, store } = await createImportedStoreForCompaction();
  createUnsafeIndexDrift(sqlitePath);
  quarantine(store, sqlitePath, "stale secondary index");
  expectIssue(
    await runStore(store),
    /integrity_check failed.*missing from index unsafe_session_index/iu,
    undefined,
    false,
  );
  expect(readQuarantine(sqlitePath, { env: store.env })?.reason).toBe("stale secondary index");

  const recovery = await runStore(store, "recover");
  expect(recovery.totals.issues).toBe(0);
  expect(recovery.targets[0]?.corruptRecovery?.movedFiles).toEqual(
    expect.arrayContaining([expect.stringMatching(/openclaw-agent\.sqlite\.corrupt-/u)]),
  );
  expect(fs.existsSync(sqlitePath)).toBe(false);
});
function rewriteIndexSchema(database: DatabaseSync, query: string) {
  database.enableDefensive?.(false);
  database.exec("PRAGMA writable_schema = ON;");
  database.prepare(query).run();
  database.exec("PRAGMA writable_schema = OFF;");
  const row = database.prepare("PRAGMA schema_version;").get();
  const version = Number(row?.schema_version ?? (row ? Object.values(row)[0] : undefined));
  database.exec(`PRAGMA schema_version = ${version + 1};`);
}

function traceRecoveryCopies(onSql?: (sql: string, steps: readonly string[]) => void) {
  const openDatabase = nodeSqlite.openNodeSqliteDatabase;
  const steps: string[] = [];
  const observe = (sql: string) => {
    if (sql.startsWith("PRAGMA integrity_check")) {
      steps.push("scan");
    } else if (sql.startsWith("REINDEX") && steps.at(-1) !== "rebuild") {
      steps.push("rebuild");
    }
    onSql?.(sql, steps);
  };
  const spy = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  spy.mockImplementation((file, options) => {
    const database = openDatabase(file, options);
    if (file.includes("openclaw-sqlite-recovery-")) {
      const exec = database.exec.bind(database);
      const prepare = database.prepare.bind(database);
      database.exec = (sql) => {
        observe(sql);
        exec(sql);
      };
      database.prepare = (sql, prepareOptions) => {
        observe(sql);
        return prepare(sql, prepareOptions);
      };
    }
    return database;
  });
  return { steps, [Symbol.dispose]: () => spy.mockRestore() };
}

function seedCacheEntries(sqlitePath: string, extraRows = 0): void {
  using database = openSqlite(sqlitePath);
  database.exec(`INSERT INTO cache_entries (scope, key, value_json, expires_at, updated_at)
    VALUES ('doctor', 'a', '1', 100, 1), ('doctor', 'b', '2', 200, 1);
    WITH RECURSIVE extra(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM extra WHERE n < ${extraRows})
    INSERT INTO cache_entries (scope, key, updated_at) SELECT 'extra', n, n FROM extra WHERE ${extraRows} > 0;
    PRAGMA wal_checkpoint(TRUNCATE);`);
}

function updateSchemaMeta(sqlitePath: string, assignment: string): void {
  using database = openSqlite(sqlitePath);
  database.exec(`UPDATE schema_meta SET ${assignment} WHERE meta_key = 'primary'`);
}

function staleTranscriptSearchIndex(sqlitePath: string): void {
  {
    using database = openSqlite(sqlitePath);
    database.exec("INSERT INTO session_transcript_fts(text) VALUES ('ab'||char(65534)||'cd')");
  }
  installSqliteFtsTokenizerMismatch(sqlitePath, "session_transcript_fts");
}

function createPreviewArchiveMarkerDatabase(sqlitePath: string): void {
  fs.rmSync(sqlitePath);
  using database = openSqlite(sqlitePath);
  database.exec(withoutAgentMemberAccess(getOpenClawAgentMigrationSchema(45)));
  seedVersion(database, 44);
}

function insertOrphanedSnapshot(sqlitePath: string): void {
  using database = openSqlite(sqlitePath);
  database.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO session_entry_snapshots (session_key, field, value_json)
    VALUES ('agent:main:missing', 'skillsSnapshot', '{}');`);
}

async function expectRecoveryRefusedInPlace(
  sqlitePath: string,
  store: Parameters<typeof importLegacyStore>[0],
  message: RegExp,
) {
  const before = fs.readFileSync(sqlitePath);
  const report = await runStore(store, "recover");
  expectIssue(report, message, "sqlite_recovery_inspect_failed");
  expect(report.targets[0]?.corruptRecovery).toBeUndefined();
  expect(fs.readFileSync(sqlitePath)).toEqual(before);
  expect(
    fs.readdirSync(path.dirname(sqlitePath)).some((entry) => entry.includes(".corrupt-")),
  ).toBe(false);
  return report.targets[0]?.issues[0]?.message;
}

function loseLastCell(page: Buffer): void {
  page.writeUInt16BE(page.readUInt16BE(3) - 1, 3);
}

function shortenLastCell(page: Buffer): void {
  const cell = page.readUInt16BE(8 + 2 * (page.readUInt16BE(3) - 1));
  page.writeUInt8(page.readUInt8(cell) - 1, cell);
}

function damagePage(sqlitePath: string, name: string, damage: (page: Buffer) => void): void {
  using database = openSqlite(sqlitePath, true);
  const size = Number(database.prepare("PRAGMA page_size").get()?.page_size);
  const root = database.prepare("SELECT rootpage FROM sqlite_schema WHERE name = ?").get(name);
  const end = Number(root?.rootpage) * size;
  const bytes = fs.readFileSync(sqlitePath);
  damage(bytes.subarray(end - size, end));
  fs.writeFileSync(sqlitePath, bytes);
}

function createUnsafeIndexDrift(sqlitePath: string): void {
  using database = openSqlite(sqlitePath);
  database.exec(`
      CREATE TABLE unsafe_session_index_records (indexed_value TEXT, alternate_value TEXT);
      CREATE INDEX unsafe_session_index ON unsafe_session_index_records(indexed_value);
      INSERT INTO unsafe_session_index_records VALUES ('alpha', 'zeta');
    `);
  rewriteIndexSchema(
    database,
    "UPDATE sqlite_schema SET sql = 'CREATE INDEX unsafe_session_index ON unsafe_session_index_records(alternate_value)' WHERE name = 'unsafe_session_index'",
  );
}

function createCanonicalCacheIndexDrift(sqlitePath: string): void {
  using database = openSqlite(sqlitePath);
  database.exec(`
      INSERT INTO cache_entries (scope, key, value_json, expires_at, updated_at)
      VALUES ('doctor', 'canonical-index', '{"ok":true}', 100, 1);
      DROP INDEX idx_agent_cache_expiry;
      CREATE INDEX idx_agent_cache_expiry ON cache_entries(key);
    `);
  rewriteIndexSchema(
    database,
    `UPDATE sqlite_schema
            SET sql = 'CREATE INDEX idx_agent_cache_expiry ON cache_entries(scope, expires_at, key) WHERE expires_at IS NOT NULL'
          WHERE name = 'idx_agent_cache_expiry'`,
  );
}

it("imports zero legacy records without parsing canonical entry JSON", async () => {
  const { env, storePath } = emptyStores();
  const database = openAgentDatabase({ agentId: "main", env });
  const agentSql = sessionSqlFixture(database.db);
  const entryJson = JSON.stringify({
    payload: "empty-import-sentinel".repeat(64 * 1024),
    sessionId: "canonical-only-session",
    updatedAt: 19,
  });
  agentSql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${"agent:main:main"}, ${"canonical-only-session"}, ${entryJson}, ${19})`.run();
  agentSql`UPDATE session_nodes SET entry_valid = 1`.run();
  const sqlitePath = database.path;
  closeAgentHandles();
  using parseSpy = vi.spyOn(JSON, "parse");
  const report = await runDoctorSessionSqlite({ env, mode: "import", store: storePath });
  expect(report.totals).toMatchObject({
    importedEntries: 0,
    issues: 0,
    legacyEntries: 0,
    sqliteEntries: 1,
  });
  expect(parseSpy.mock.calls.some(([value]) => value === entryJson)).toBe(false);
  expectDatabase(sqlitePath, {
    "SELECT entry_json FROM session_nodes": [{ entry_json: entryJson }],
  });
});

it.each(["dry-run", "sqlite-only", "directory"] as const)(
  "inspects %s stores without mutating them",
  async (kind) => {
    const legacy = kind !== "sqlite-only" ? createLegacyStore() : undefined;
    const stateDir = legacy?.stateDir ?? autoCleanupTempDirs.make("openclaw-doctor-inspection-");
    const storePath =
      legacy?.storePath ?? path.join(stateDir, "agents/main/sessions", "sessions.json");
    const env = legacy?.env ?? { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    if (kind === "sqlite-only") {
      await seedSession(env, storePath, "sqlite-session");
    }
    const report = await runDoctorSessionSqlite({
      env,
      mode: kind === "dry-run" ? "dry-run" : "inspect",
      ...(kind === "sqlite-only"
        ? { allAgents: true, cfg: {} }
        : { store: kind === "directory" ? path.dirname(storePath) : storePath }),
    });
    if (kind === "directory") {
      expectIssue(report, /not a regular file/u, "store_unreadable");
      return;
    }
    expect(report.totals).toMatchObject({
      issues: 0,
      legacyEntries: kind === "sqlite-only" ? 0 : 1,
      sqliteEntries: kind === "sqlite-only" ? 1 : 0,
      targets: 1,
      ...(kind === "dry-run"
        ? {
            importedEntries: 0,
            importedTranscriptEvents: 0,
            unreferencedJsonlFiles: 2,
            validatedEntries: 1,
            validatedTranscriptEvents: 2,
          }
        : {}),
    });
    if (kind === "sqlite-only") {
      expect(fs.existsSync(storePath)).toBe(false);
    } else {
      expect(report.targets[0]?.sqlitePath).toBeTruthy();
      expect(fs.existsSync(report.targets[0]?.sqlitePath ?? "")).toBe(false);
    }
  },
);

it("migrates a dormant historical agent database before all-agent import compaction", async () => {
  const agentIds = ["dormant", "current"];
  const { env } = emptyStores(agentIds);
  openOpenClawStateDatabase({ env });
  expect(readAgentDatabaseDeletionSnapshot(env)?.retainedDeletions).toEqual({ status: "empty" });
  const dormantPath = createHistoricalV1({ agentId: "dormant", env });
  const currentPath = openAgentDatabase({ agentId: "current", env }).path;
  closeAgentHandles();
  const currentUpdatedAt = (() => {
    using db = openSqlite(currentPath, true);
    const query = "SELECT updated_at FROM schema_meta WHERE meta_key = 'primary'";
    return expectDefined(db.prepare(query).get(), "schema metadata").updated_at;
  })();
  const report = await runDoctorSessionSqlite({
    allAgents: true,
    cfg: { agents: { entries: Object.fromEntries(agentIds.map((id) => [id, {}])) } },
    env,
    mode: "import",
  });

  expect(report.totals).toMatchObject({ importedEntries: 0, issues: 0, targets: 2 });
  expect(report.targets.find((target) => target.agentId === "dormant")?.compact).toMatchObject({
    skipped: false,
  });
  expectDatabase(
    dormantPath,
    {
      "PRAGMA user_version": [{ user_version: OPENCLAW_AGENT_SCHEMA_VERSION }],
      "SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'": [
        { schema_version: OPENCLAW_AGENT_SCHEMA_VERSION },
      ],
      "PRAGMA integrity_check": [{ integrity_check: "ok" }],
      "PRAGMA foreign_key_check": [],
    },
    {
      session_windows: expect.arrayContaining(["session_scope"]),
      memory_index_sources: ["id", "path", "source", "hash", "mtime", "size"],
    },
  );
  expectDatabase(currentPath, {
    "SELECT schema_version, updated_at FROM schema_meta WHERE meta_key = 'primary'": [
      { schema_version: OPENCLAW_AGENT_SCHEMA_VERSION, updated_at: currentUpdatedAt },
    ],
  });
});

it("keeps mismatched older agent schema versions blocking during all-agent import", async () => {
  const { env } = emptyStores(["drifted"], "token=supersecret");
  const sqlitePath = openAgentDatabase({ agentId: "drifted", env }).path;
  closeAgentHandles();

  setSchemaVersions(sqlitePath, 1, 2);

  const report = await runDoctorSessionSqlite({
    allAgents: true,
    cfg: { agents: { entries: { drifted: {} } } },
    env,
    mode: "import",
  });

  expectIssue(report, /uses schema version 1/iu);
  const manifest = readMigrationManifest(report.migrationRun?.manifestPath);
  expect(manifest.failedAt).toBeTruthy();
  expect(manifest.failureReports).toBeDefined();
  const failureReport = failureMarkdown(report);
  expect(failureReport).toContain("sqlite_compact_failed");
  expect(failureReport).toContain("openclaw doctor --session-sqlite recover --github-issue");
  expect(failureReport).not.toContain("supersecret");
  expectDatabase(sqlitePath, {
    "PRAGMA user_version": [{ user_version: 1 }],
    "SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'": [{ schema_version: 2 }],
  });
});
function createHistoricalV1(params: { agentId: string; env: NodeJS.ProcessEnv }): string {
  const sqlitePath = resolveAgentPath(params);
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  using database = openSqlite(sqlitePath);
  database.exec(
    fs.readFileSync(
      new URL("../../test/fixtures/sqlite/openclaw-agent-schema-v1.sql", import.meta.url),
      "utf8",
    ),
  );
  database.exec("PRAGMA user_version = 1;");
  sessionSqlFixture(database)`INSERT INTO schema_meta
    (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
    VALUES ('primary', 'agent', 1, ${params.agentId}, NULL, 1, 1)`.run();
  return sqlitePath;
}
