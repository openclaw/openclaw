import { readdirSync } from "node:fs";
import path from "node:path";
import { constants, DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { enableNodeSqliteKyselyStatementCache } from "../infra/kysely-sync-cache-state.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { sqliteDatabaseAdmissionState } from "../infra/sqlite-database-admission-context.js";
import { runSqliteSchemaReadSnapshotSync } from "../infra/sqlite-pinned-read-snapshot.js";
import { admitSqliteSchema, runSqliteReadOperationSync } from "../infra/sqlite-schema-facts.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { createUpdateRun } from "../infra/update-run-ledger.js";
import { listUpdateRuns } from "../infra/update-run-reader.js";
import { ABANDONED_UPDATE_RUN_MS } from "../infra/update-run-timeouts.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import * as stateAdmission from "./openclaw-state-db-admission.js";
import {
  getStateSchemaVersionAdmission,
  publishStateSchemaVersionAdmission,
} from "./openclaw-state-db-admission.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { openDoctorStateSchemaReadAdmission } from "./openclaw-state-db-doctor-schema.js";
import { assertExistingOpenClawStateRuntimeSchema } from "./openclaw-state-db-existing-schema.js";
import { markCurrentStateSchemaVersion } from "./openclaw-state-db-maintenance.js";
import { withExistingOpenClawStateSchema } from "./openclaw-state-db-schema-policy.js";
import {
  assertSupportedStateSchemaVersion,
  CONTENT_VERSION_KEY,
  readStateSchemaContentVersion,
  readStateSchemaContentVersionRow,
  readStateSchemaVersionMetadata,
} from "./openclaw-state-db-schema-version.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { reconcileOpenClawStateSchemaPublicationAsync } from "./openclaw-state-schema-publication.async.js";
import { resolveStateSchemaVersionToPublish } from "./openclaw-state-schema-publication.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const databases: DatabaseSync[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    for (const database of databases.splice(0).toReversed()) {
      database.close();
    }
    cleanup();
  }),
);
const schema = `
  CREATE TABLE config_machine_state (
    state_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  PRAGMA user_version = 7;
`;

function openDatabase(
  options: {
    pathname?: string;
    marker?: number;
    tracking?: "untracked" | "unadmitted";
  } = {},
) {
  const pathname = options.pathname ?? ":memory:";
  const database =
    options.tracking === "untracked"
      ? new DatabaseSync(pathname)
      : openNodeSqliteDatabase(pathname);
  databases.push(database);
  database.exec(schema);
  if (options.marker !== undefined) {
    database
      .prepare("INSERT INTO config_machine_state VALUES (?, ?, 1)")
      .run(CONTENT_VERSION_KEY, String(options.marker));
  }
  enableNodeSqliteKyselyStatementCache(database);
  if (!options.tracking) {
    admitSqliteSchema(database);
  }
  return database;
}

const read = (database: DatabaseSync, published?: number) =>
  runSqliteReadOperationSync(database, () => readStateSchemaContentVersion(database, published));

describe("shared-state content version facts", () => {
  it("does not publish a delayed zero header over a sibling's completed bootstrap", () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("state-bootstrap-publication-") };
    const pathname = path.join(env.OPENCLAW_STATE_DIR, "state.sqlite");
    const reader = openNodeSqliteDatabase(pathname);
    databases.push(reader);
    admitSqliteSchema(reader);
    const remember = stateAdmission.rememberStateSchemaVersionAdmission;
    using publication = vi.spyOn(stateAdmission, "rememberStateSchemaVersionAdmission");
    publication.mockImplementationOnce((...args) => {
      openOpenClawStateDatabase({ path: pathname, env });
      remember(...args);
    });
    expect(readStateSchemaContentVersion(reader)).toBe(0);
    expect(reader.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_STATE_SCHEMA_VERSION,
    });
    expect(readStateSchemaContentVersion(reader)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
  });

  it.each(["absent table", "absent row", "present row"] as const)(
    "reads the previous writer with content metadata (%s) without caching row values",
    (content) => {
      const database = openDatabase(content === "present row" ? { marker: 11 } : {});
      if (content === "absent table") {
        database.exec("DROP TABLE config_machine_state");
      }
      database.exec(`
        CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, app_version TEXT);
        INSERT INTO schema_meta VALUES ('primary', '2026.11.6');
      `);
      const beforeAdmission = readStateSchemaVersionMetadata(database);
      expect(beforeAdmission?.app_version).toBe("2026.11.6");
      if (content === "present row") {
        expect(readStateSchemaContentVersionRow(database)?.value_json).toBe("11");
      } else if (content === "absent row") {
        expect(readStateSchemaContentVersionRow(database)).toBeUndefined();
      } else {
        expect(() => readStateSchemaContentVersionRow(database)).toThrow(/no such table/);
      }
      database.exec("UPDATE schema_meta SET app_version = '2026.11.13'");
      expect(readStateSchemaVersionMetadata(database)?.app_version).toBe("2026.11.13");
      expect(beforeAdmission?.app_version).toBe("2026.11.6");
    },
  );

  it.each([
    { marker: undefined, expected: [13, 7, 5] },
    { marker: 11, expected: [13, 11, 11] },
  ])("reuses marker $marker without retaining the caller's floor", ({ marker, expected }) => {
    const database = openDatabase({
      marker,
      pathname: path.join(tempDirs.make("openclaw-content-version-"), "state.sqlite"),
    });
    const observation = observeSqliteReadSql(StatementSync.prototype);
    try {
      for (const [index, published] of [13, undefined, 5].entries()) {
        expect(read(database, published)).toBe(expected[index]);
      }
      expect(
        observation.queries.filter((sql) => /from "config_machine_state"/iu.test(sql)),
      ).toHaveLength(1);
      expect(
        observation.queries.filter((sql) =>
          /^PRAGMA data_version$|FROM main\.pragma_data_version\(\)\s*$/iu.test(sql.trim()),
        ),
      ).toHaveLength(0);
    } finally {
      observation.restore();
    }
  });

  it("reads untracked mutation, rollback, malformed content, and schema replacement directly", () => {
    const database = openDatabase({ tracking: "untracked" });
    const write = database.prepare("INSERT OR REPLACE INTO config_machine_state VALUES (?, ?, 1)");
    expect(read(database)).toBe(7);
    write.run(CONTENT_VERSION_KEY, "11");
    expect(read(database)).toBe(11);
    database.exec("BEGIN; SAVEPOINT marker");
    write.run(CONTENT_VERSION_KEY, "12");
    expect(read(database)).toBe(12);
    database.exec("ROLLBACK TO marker");
    expect(read(database)).toBe(11);
    database.exec("RELEASE marker; COMMIT");
    expect(read(database)).toBe(11);
    write.run(CONTENT_VERSION_KEY, "malformed");
    expect(() => read(database)).toThrow("Invalid shared state schema content version");
    write.run(CONTENT_VERSION_KEY, "11");
    database.exec("PRAGMA user_version = 14");
    expect(read(database)).toBe(14);
    database.exec("DROP TABLE config_machine_state");
    expect(read(database)).toBe(14);
    database.exec(schema);
    database
      .prepare("INSERT INTO config_machine_state VALUES (?, ?, 1)")
      .run(CONTENT_VERSION_KEY, "19");
    expect(read(database)).toBe(19);
  });

  it("observes raw foreign increases after an untracked pinned snapshot ends", () => {
    const pathname = path.join(tempDirs.make("openclaw-content-version-"), "state.sqlite");
    const database = openDatabase({ pathname, marker: 11, tracking: "untracked" });
    database.exec("PRAGMA journal_mode=WAL");
    const peer = new DatabaseSync(pathname);
    databases.push(peer);
    const update = peer.prepare(
      "UPDATE config_machine_state SET value_json = ? WHERE state_key = ?",
    );
    expect(read(database)).toBe(11);
    update.run("12", CONTENT_VERSION_KEY);
    expect(read(database)).toBe(12);
    runSqliteSchemaReadSnapshotSync(database, () => {
      expect(read(database)).toBe(12);
      update.run("13", CONTENT_VERSION_KEY);
      expect(read(database)).toBe(12);
    });
    expect(read(database)).toBe(13);
  });

  it.skipIf(typeof DatabaseSync.prototype.setAuthorizer !== "function")(
    "does not reuse a scalar across changing native authorization",
    () => {
      const database = openDatabase({ marker: 11 });
      expect(read(database)).toBe(11);
      let allow = true;
      database.setAuthorizer(() => (allow ? constants.SQLITE_OK : constants.SQLITE_DENY));
      expect(read(database)).toBe(11);
      allow = false;
      expect(() => read(database)).toThrow(/not authorized/iu);
      allow = true;
      expect(read(database)).toBe(11);
      database.setAuthorizer(null);
      expect(read(database)).toBe(11);
    },
  );

  it.each(["untracked", "unadmitted", "outside-operation"] as const)(
    "respects physical format admission for %s reads",
    (tracking) => {
      const database = openDatabase({
        marker: 11,
        tracking: tracking === "outside-operation" ? undefined : tracking,
      });
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        for (let index = 0; index < 3; index += 1) {
          expect(
            tracking === "outside-operation"
              ? readStateSchemaContentVersion(database)
              : read(database),
          ).toBe(11);
        }
        expect(
          observation.queries.filter((sql) => /from "config_machine_state"/iu.test(sql)),
        ).toHaveLength(tracking === "outside-operation" ? 1 : 3);
        for (const userVersion of [7, 0]) {
          database.exec(`PRAGMA user_version = ${userVersion}`);
          observation.queries.length = 0;
          expect(assertSupportedStateSchemaVersion(database, ":memory:")).toBe(userVersion);
          expect(
            observation.queries.filter((sql) => /^PRAGMA user_version\b/iu.test(sql)),
          ).toHaveLength(tracking === "outside-operation" ? 0 : 1);
        }
        database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`);
        observation.queries.length = 0;
        expect(() => assertSupportedStateSchemaVersion(database, ":memory:")).toThrow(
          /newer schema version/iu,
        );
        expect(
          observation.queries.filter((sql) => /from "config_machine_state"/iu.test(sql)),
        ).toHaveLength(1);
      } finally {
        observation.restore();
      }
    },
  );
});

it("publishes migration-owned content markers through rollback and authorizer checks", () => {
  using database = openNodeSqliteDatabase(":memory:");
  for (const table of ["config_machine_state", "audit_events", "update_runs"]) {
    database.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, table));
  }
  database.prepare("INSERT INTO config_machine_state VALUES (?, '1', 1)").run(CONTENT_VERSION_KEY);
  database
    .prepare(`INSERT INTO update_runs (
    run_id, created_at_ms, updated_at_ms, trigger, phase, status,
    origin_json, target_json, before_json, after_json, steps_json, verification_json, repair_json
  ) VALUES ('deferred-marker', ?, ?, 'cli', 'verifying', 'running', '{}', '{}',
    '{"version":"2026.9.2"}', '{}', '[]', '{}', '[]')`)
    .run(Date.now(), Date.now());
  database.exec("PRAGMA user_version=1");
  admitSqliteSchema(database);
  const readVersion = (published?: number) =>
    runSqliteReadOperationSync(database, () => readStateSchemaContentVersion(database, published));
  expect(readVersion()).toBe(1);
  const refusal = new Error("synthetic migration rollback");
  runSqliteImmediateTransactionSync(database, () => {
    expect(() =>
      runSqliteImmediateTransactionSync(database, () => {
        database
          .prepare("UPDATE config_machine_state SET value_json='2' WHERE state_key=?")
          .run(CONTENT_VERSION_KEY);
        publishStateSchemaVersionAdmission(database, { userVersion: 1, contentVersion: 2 });
        expect(readVersion()).toBe(2);
        throw refusal;
      }),
    ).toThrow(refusal);
    expect(
      database
        .prepare("SELECT value_json FROM config_machine_state WHERE state_key=?")
        .get(CONTENT_VERSION_KEY),
    ).toEqual({ value_json: "1" });
    expect(readVersion()).toBe(1);
    database.exec("SAVEPOINT raw_marker");
    database
      .prepare("UPDATE config_machine_state SET value_json='2' WHERE state_key=?")
      .run(CONTENT_VERSION_KEY);
    publishStateSchemaVersionAdmission(database, { userVersion: 1, contentVersion: 2 });
    expect(readVersion()).toBe(2);
    database.exec("ROLLBACK TO raw_marker; RELEASE raw_marker");
    expect(
      database
        .prepare("SELECT value_json FROM config_machine_state WHERE state_key=?")
        .get(CONTENT_VERSION_KEY),
    ).toEqual({ value_json: "1" });
    expect(readVersion()).toBe(1);
  });
  expect(readVersion()).toBe(1);
  expect(() =>
    runSqliteImmediateTransactionSync(database, () => {
      markCurrentStateSchemaVersion(database);
      expect(readVersion()).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
      throw refusal;
    }),
  ).toThrow(refusal);
  expect(readVersion()).toBe(1);
  runSqliteImmediateTransactionSync(database, () => markCurrentStateSchemaVersion(database));
  expect(readVersion()).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
  expect(readVersion(OPENCLAW_STATE_SCHEMA_VERSION + 1)).toBe(OPENCLAW_STATE_SCHEMA_VERSION + 1);
  expect(readVersion()).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
  database.setAuthorizer((action, table) =>
    action === constants.SQLITE_READ && table === "config_machine_state"
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  );
  expect(readVersion).toThrowError(
    expect.objectContaining({ code: "ERR_SQLITE_ERROR", errcode: 23 }),
  );
  database.setAuthorizer(null);
  expect(readVersion()).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
});

describe("repeated schema admission", () => {
  it("keeps admission facts bounded while Doctor rereads a held state database", () => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-doctor-reads-") } };
    const db = requireNativeSqliteDatabase(openOpenClawStateDatabase(options).db);
    const nativeOptions = { ...options, allowNativeRead: true as const };
    const readFacts = () => sqliteDatabaseAdmissionState.connections.get(db)!.facts;
    const inspect = (count: number) => {
      for (let index = 0; index < count; index += 1) {
        expect(listUpdateRuns({}, nativeOptions, openDoctorStateSchemaReadAdmission)).toEqual([]);
      }
    };
    inspect(2);
    const settled = readFacts().size;
    inspect(200);
    expect(readFacts().size).toBe(settled);
    const history = readFacts().get("state.schema-version-history")?.value;
    expect(history).toBeInstanceOf(Map);
    expect(history).toHaveProperty("size", 128);
  });

  it("reads the version of an old snapshot after newer admissions replace it", () => {
    const pathname = path.join(tempDirs.make("state-old-snapshot-"), "state.sqlite");
    const writer = openDatabase({ pathname, marker: 11 });
    writer.exec("PRAGMA journal_mode=WAL");
    const reader = openNodeSqliteDatabase(pathname);
    databases.push(reader);
    admitSqliteSchema(reader);
    runSqliteSchemaReadSnapshotSync(reader, () => {
      reader.prepare("SELECT value_json FROM config_machine_state").all();
      const update = writer.prepare("UPDATE config_machine_state SET value_json = ?");
      for (let marker = 12; marker < 212; marker += 1) {
        writer.exec(`CREATE TABLE generation_${marker} (value INTEGER)`);
        update.run(String(marker));
        admitSqliteSchema(writer);
        publishStateSchemaVersionAdmission(writer, { userVersion: 7, contentVersion: marker });
      }
      expect(readStateSchemaContentVersion(reader)).toBe(11);
    });
    expect(readStateSchemaContentVersion(writer)).toBe(211);
    expect(readStateSchemaContentVersion(reader)).toBe(211);
  });
});

async function createDeferredState() {
  const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-publication-worker-") } };
  const { db } = openOpenClawStateDatabase(options);
  const run = createUpdateRun({ trigger: "cli", before: { version: "2026.9.2" } }, options);
  db.prepare(
    "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
  ).run("state.schema.contentVersion", String(OPENCLAW_STATE_SCHEMA_VERSION), Date.now());
  db.exec(`PRAGMA user_version = 15;
    UPDATE schema_meta SET schema_version = 15 WHERE meta_key = 'primary';`);
  await closeOpenClawStateDatabaseAsync();
  return { options, run, database: openOpenClawStateDatabase(options) };
}

describe("shared state schema publication worker", () => {
  it("publishes through the worker after an in-process updater write and refreshes retained facts", async () => {
    const { options, run, database } = await createDeferredState();
    const { db } = database;
    expect(getStateSchemaVersionAdmission(db)).toEqual({
      userVersion: 15,
      contentVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    });
    const sql = observeMainThreadSql();
    sql.calibrate();
    try {
      expect(await reconcileOpenClawStateSchemaPublicationAsync(options)).toEqual({
        runId: run.runId,
        updaterVersion: "2026.9.2",
        publishAfterMs: run.updatedAtMs + ABANDONED_UPDATE_RUN_MS + 1,
      });
      sql.expectIdle();

      const finishedAtMs = Date.now() - 10 * 60_000;
      db.prepare(
        "UPDATE update_runs SET status = 'succeeded', phase = 'finished', finished_at_ms = ?, updated_at_ms = ? WHERE run_id = ?",
      ).run(finishedAtMs, finishedAtMs, run.runId);

      sql.clear();
      expect(
        await withExistingOpenClawStateSchema({ path: database.path }, () =>
          reconcileOpenClawStateSchemaPublicationAsync(options),
        ),
      ).toBeUndefined();
      sql.expectIdle();
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 15 });
      expect(getStateSchemaVersionAdmission(db)?.userVersion).toBe(15);

      sql.clear();
      expect(await reconcileOpenClawStateSchemaPublicationAsync(options)).toBeUndefined();
      sql.expectIdle();
      expect(db.prepare("PRAGMA user_version").get()).toEqual({
        user_version: OPENCLAW_STATE_SCHEMA_VERSION,
      });
      expect(
        db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get(),
      ).toEqual({ schema_version: OPENCLAW_STATE_SCHEMA_VERSION });
      expect(getStateSchemaVersionAdmission(db)).toEqual({
        userVersion: OPENCLAW_STATE_SCHEMA_VERSION,
        contentVersion: OPENCLAW_STATE_SCHEMA_VERSION,
      });
    } finally {
      sql.restore();
    }
  });

  it("leaves a missing state database and its parent directory uncreated", async () => {
    const stateDir = tempDirs.make("state-publication-missing-");
    const sql = observeMainThreadSql();
    sql.calibrate();
    try {
      expect(
        await reconcileOpenClawStateSchemaPublicationAsync({
          path: path.join(stateDir, "missing", "state.db"),
          env: { OPENCLAW_STATE_DIR: stateDir },
        }),
      ).toBeUndefined();
      sql.expectIdle();
      expect(readdirSync(stateDir)).toEqual([]);
    } finally {
      sql.restore();
    }
  });
});

it("publishes and clears an explicit state floor in the version writer's transaction", () => {
  using database = openNodeSqliteDatabase(":memory:");
  database.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "config_machine_state"));
  runSqliteImmediateTransactionSync(database, () =>
    resolveStateSchemaVersionToPublish(database, 1),
  );
  admitSqliteSchema(database);
  expect(read(database)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
  expect(getStateSchemaVersionAdmission(database)?.minReader).toBe(1);
  const floor = database.prepare("SELECT min_reader FROM config_machine_state WHERE state_key=?");
  expect(() =>
    runSqliteImmediateTransactionSync(database, () => {
      resolveStateSchemaVersionToPublish(database);
      throw new Error("rollback strict publication");
    }),
  ).toThrow("rollback strict publication");
  expect(floor.get(CONTENT_VERSION_KEY)).toEqual({ min_reader: 1 });
  runSqliteImmediateTransactionSync(database, () => resolveStateSchemaVersionToPublish(database));
  expect(floor.get(CONTENT_VERSION_KEY)).toEqual({ min_reader: null });
  expect(getStateSchemaVersionAdmission(database)?.minReader).toBeUndefined();
});

describe("shared-state reader floor", () => {
  it.each([
    { minReader: OPENCLAW_STATE_SCHEMA_VERSION, admitted: true },
    { minReader: OPENCLAW_STATE_SCHEMA_VERSION + 1, admitted: false },
    { minReader: null, admitted: false },
  ])("opens only when reader T satisfies floor $minReader", async ({ minReader, admitted }) => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-reader-floor-") } };
    const current = openOpenClawStateDatabase(options);
    const pathname = current.path;
    await closeOpenClawStateDatabaseAsync();
    const futureVersion = OPENCLAW_STATE_SCHEMA_VERSION + 1;
    {
      using writer = openNodeSqliteDatabase(pathname);
      writer.exec("BEGIN IMMEDIATE");
      writer.exec(`
        ALTER TABLE config_machine_state ADD COLUMN min_reader INTEGER;
        CREATE TABLE future_state_notes (note TEXT) STRICT;
        ALTER TABLE audit_events ADD COLUMN future_note TEXT;
        PRAGMA user_version = ${futureVersion};
        UPDATE schema_meta SET schema_version = ${futureVersion}, app_version = '2099.1.1'
          WHERE meta_key = 'primary';
      `);
      writer
        .prepare(
          `INSERT INTO config_machine_state (state_key, value_json, updated_at_ms, min_reader)
         VALUES (?, ?, 1, ?) ON CONFLICT(state_key) DO UPDATE
           SET value_json=excluded.value_json, min_reader=excluded.min_reader`,
        )
        .run(CONTENT_VERSION_KEY, String(futureVersion), minReader);
      writer.exec("COMMIT");
    }
    using reader = new DatabaseSync(pathname, { readOnly: true });
    if (!admitted) {
      expect(() => assertExistingOpenClawStateRuntimeSchema(reader, pathname)).toThrow(
        /newer schema version.*Minimum reader schema version/isu,
      );
      expect(() => openOpenClawStateDatabase(options)).toThrow(/newer schema version/iu);
      return;
    }
    const before = reader.prepare("SELECT * FROM schema_meta").all();
    expect(() => assertExistingOpenClawStateRuntimeSchema(reader, pathname)).not.toThrow();
    const reopened = openOpenClawStateDatabase(options);
    expect(reopened.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: futureVersion,
    });
    expect(reopened.db.prepare("SELECT * FROM schema_meta").all()).toEqual(before);
    expect(
      reopened.db
        .prepare("SELECT value_json, min_reader FROM config_machine_state WHERE state_key=?")
        .get(CONTENT_VERSION_KEY),
    ).toEqual({
      value_json: String(futureVersion),
      min_reader: minReader,
    });
    await closeOpenClawStateDatabaseAsync();
  });
});
