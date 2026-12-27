// Recipient authority is the strict step after upstream's schema 50 (transcript report runs), 49
// (cache projection, which leaves SQLite unchanged) and 48 (trajectory archive). SQLite's
// v47 DDL is byte identical to the captured v45 DDL because v46 and v47 change PostgreSQL search only.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "../infra/node-sqlite.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { withoutAgentColdNavigation } from "./openclaw-agent-cold-navigation-schema.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_CONTINUATION_LINEAGE_TABLES,
  withoutAgentContinuationLineageSchema,
} from "./openclaw-agent-continuation-lineage-schema.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { ensureSessionKeyContractSchemaInTransaction } from "./openclaw-agent-db-schema-helpers.js";
import {
  assertCurrentAgentSchemaMetadata,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-read.js";
import { migrateSessionRecipientAuthorityInTransaction } from "./openclaw-agent-db-session-migrations.js";
import {
  closeOpenClawAgentDatabasesForTest,
  ensureOpenClawAgentDatabaseSchema,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  openOpenClawAgentDatabase as openOpenClawAgentDatabaseRuntime,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.js";
import { removeCanonicalValidationFromHistoricalAgentFixture } from "./openclaw-agent-db.test-support.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
  withoutSessionRecipientAuthoritySchema,
} from "./openclaw-agent-recipient-authority-schema.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { materializeV21WorkerAgentDatabase } from "./openclaw-agent-schema-v21.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_V24_SQL } from "./openclaw-agent-schema-v24.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { withoutAgentColdCleanupMarks } from "./openclaw-agent-session-transcript-archive-schema.js";
import { withoutAgentOptionalReferencesIndex } from "./openclaw-agent-storage-schema.js";
import { withoutAgentTrajectoryArchive } from "./openclaw-agent-trajectory-archive-schema.js";
import { withoutAgentTranscriptReportRuns } from "./openclaw-agent-transcript-report-runs-schema.js";
import {
  assertOpenClawMigrationWitnessPreserved,
  captureOpenClawMigrationWitness,
} from "./openclaw-migration-witness.js";
import {
  AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
  AGENT_SEARCH_CASE_SCHEMA_VERSION,
  AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import {
  agentWitness,
  expectVersion,
  migrationFixture,
  rows,
  seedVersion,
} from "./schema-migration.test-support.js";

const agentDbTempDirs: string[] = [];
let sharedStateDatabaseTemplatePath: string | undefined;

function createTempStateDir(): string {
  return makeTempDir(agentDbTempDirs, "openclaw-agent-db-");
}

function ensureSharedStateDatabaseTemplate(): string {
  if (sharedStateDatabaseTemplatePath) {
    return sharedStateDatabaseTemplatePath;
  }
  const stateDir = makeTempDir(agentDbTempDirs, "openclaw-agent-db-shared-state-");
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const database = openOpenClawStateDatabase({ env });
  sharedStateDatabaseTemplatePath = database.path;
  closeOpenClawStateDatabaseForTest();
  return sharedStateDatabaseTemplatePath;
}

function materializeSharedStateDatabase(env: NodeJS.ProcessEnv | undefined): void {
  const stateDatabasePath = resolveOpenClawStateSqlitePath(env);
  if (!fs.existsSync(stateDatabasePath)) {
    // Agent schema tests own the per-agent database. Seed the shared registry
    // from one real closed database instead of rebuilding its full schema per case.
    fs.mkdirSync(path.dirname(stateDatabasePath), { recursive: true });
    fs.copyFileSync(ensureSharedStateDatabaseTemplate(), stateDatabasePath);
  }
}

function openOpenClawAgentDatabase(
  options: Parameters<typeof openOpenClawAgentDatabaseRuntime>[0],
) {
  materializeSharedStateDatabase(options.env);
  return openOpenClawAgentDatabaseRuntime(options);
}

async function migrateAndOpenLegacyAgentDatabaseForTest(
  options: Parameters<typeof openOpenClawAgentDatabase>[0],
) {
  // Prepare the unrelated registry before the real maintenance lease's acquisition budget.
  materializeSharedStateDatabase(options.env);
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(pathname);
  try {
    await withAgentDatabaseMaintenanceLease({ env: options?.env }, async () =>
      ensureOpenClawAgentDatabaseSchema(database, options),
    );
  } finally {
    database.close();
  }
  return openOpenClawAgentDatabase(options);
}

/** Release DDL captured from exact upstream commits; never derived from the current schema. */
function readCapturedAgentSchema(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/sqlite/${name}`, import.meta.url), "utf8");
}

function schemaLayout(sql: string): string {
  return sql
    .replaceAll(/^\s*--.*\n/gmu, "")
    .replaceAll(/\n{2,}/gu, "\n")
    .trim();
}

const AUTHORITY = {
  sessionKey: "agent:main:retained-authority",
  epoch: "55555555-5555-4555-8555-555555555555",
};

const CAPTURED_SESSION = {
  sessionKey: "agent:main:captured",
  entryJson: JSON.stringify({ sessionId: "captured-session", updatedAt: 1 }),
};

/** Writes a closed agent database from historical DDL plus one settled session row. */
function stageAgentDatabase(env: NodeJS.ProcessEnv, ddl: string, version: number): string {
  materializeSharedStateDatabase(env);
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  using database = new DatabaseSync(databasePath);
  database.exec(ddl);
  // A DDL file is schema only; live databases also hold the schema's seed rows.
  database.exec(`PRAGMA user_version = ${version};
    INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
    VALUES ('primary', 'agent', ${version}, 'main', 1, 1);
    INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);`);
  database
    .prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
    )
    .run(CAPTURED_SESSION.sessionKey, "captured-session", CAPTURED_SESSION.entryJson);
  database.exec("UPDATE session_nodes SET entry_valid = 1");
  return databasePath;
}

/**
 * Writes a schema-24 file from upstream's frozen released DDL. Upstream's steps 27–31 rebuild
 * tables, so a current database rolled back to 24 is not a schema 24 ever wrote.
 */
function stageSchema24AgentDatabase(env: NodeJS.ProcessEnv): string {
  return stageAgentDatabase(env, OPENCLAW_AGENT_SCHEMA_V24_SQL, 24);
}

function readSchemaMarkers(handle: EngineConnection) {
  const database = requireNativeSqliteDatabase(handle);
  return {
    userVersion: readSqliteUserVersion(database),
    schemaVersion: database
      .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
      .get()?.schema_version,
  };
}

function hasRecipientAuthorityTable(handle: EngineConnection): boolean {
  return (
    requireNativeSqliteDatabase(handle)
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_recipient_authority'",
      )
      .get() !== undefined
  );
}

const upstreamV50Fixture = migrationFixture({
  seed(database) {
    database.exec(getOpenClawAgentMigrationSchema(AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION));
    seedVersion(database, AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION);
    database.exec(`INSERT INTO session_nodes (session_key, current_session_id, entry_json, entry_valid, updated_at)
        VALUES ('agent:main:retained', 'retained', '{"sessionId":"retained","updatedAt":1}', 1, 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('retained', 'agent:main:retained', 1, 1);
      INSERT INTO transcript_events (session_id, seq, event_json, created_at)
        VALUES ('retained', 1, '{"type":"message","message":{"role":"user","content":"retained"}}', 1);
      INSERT INTO cache_entries (scope, key, value_json, updated_at)
        VALUES ('talk-client-voice-sessions', 'voice', '{"status":"open"}', 1);`);
  },
  predecessor: AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
  target: OPENCLAW_AGENT_SCHEMA_VERSION,
  scope: [
    "schema_meta",
    "session_nodes",
    RECIPIENT_AUTHORITY_TABLE,
    ...AGENT_CONTINUATION_LINEAGE_TABLES,
  ],
});

afterAll(() => {
  cleanupTempDirs(agentDbTempDirs);
});

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

describe("openclaw agent database", () => {
  it("upgrades v18 embedded recipient authority without parsing Doctor-owned malformed rows", async () => {
    const stateDir = createTempStateDir();
    const env = { OPENCLAW_STATE_DIR: stateDir };
    // The frozen v21 schema carries no session_recipient_authority table.
    const databasePath = materializeV21WorkerAgentDatabase(stateDir);
    const validKey = "agent:worker-1:valid-authority";
    const malformedKey = "agent:worker-1:malformed-authority";
    const epoch = "11111111-1111-4111-8111-111111111111";
    const { DatabaseSync } = requireNodeSqlite();
    const legacy = new DatabaseSync(databasePath);
    removeCanonicalValidationFromHistoricalAgentFixture(legacy);
    legacy.exec(`
      PRAGMA user_version = 18;
      UPDATE schema_meta SET schema_version = 18 WHERE meta_key = 'primary';
    `);
    legacy
      .prepare(
        `INSERT INTO session_nodes (
           session_key, current_session_id, entry_json, entry_valid, updated_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        validKey,
        "valid-session",
        JSON.stringify({
          sessionId: "valid-session",
          updatedAt: 10,
          recipientAuthorityEpoch: epoch,
        }),
        1,
        10,
      );
    legacy
      .prepare(
        `INSERT INTO session_nodes (
           session_key, current_session_id, entry_json, entry_valid, updated_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(malformedKey, "malformed-session", "{malformed", -1, 20);
    legacy
      .prepare("UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?")
      .run(1, validKey);
    legacy
      .prepare("UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?")
      .run(-1, malformedKey);
    legacy.close();

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({
      agentId: "worker-1",
      env,
    });

    expect(
      migrated.db
        .prepare(
          "SELECT session_key, entry_json, entry_valid FROM session_nodes WHERE session_key IN (?, ?) ORDER BY session_key",
        )
        .all(malformedKey, validKey),
    ).toEqual([
      { session_key: malformedKey, entry_json: "{malformed", entry_valid: -1 },
      {
        session_key: validKey,
        entry_json: JSON.stringify({ sessionId: "valid-session", updatedAt: 10 }),
        entry_valid: 1,
      },
    ]);
    expect(
      migrated.db
        .prepare("SELECT session_key, epoch FROM session_recipient_authority WHERE session_key = ?")
        .get(validKey),
    ).toEqual({ session_key: validKey, epoch });
  });

  // Upstream freezes its historical PostgreSQL schemas byte for byte; the authority statement must
  // leave with its blank-line separator or every predecessor carries a doubled one.
  it("derives every historical PostgreSQL schema without a doubled separator", () => {
    for (const migration of agentEngineSchema.postgresMigrations ?? []) {
      expect(migration.fromSchema.postgres, `schema ${migration.version - 1}`).not.toContain(
        "\n\n\n",
      );
    }
  });

  it("declares a strict PostgreSQL reader floor for the recipient-authority step", () => {
    const step = agentEngineSchema.postgresMigrations?.find(
      (migration) => migration.version === AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
    );
    expect(step?.minReader).toBe(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION);
  });

  // Stores below recipient authority take lazy additive ensures; none may install it outside its
  // versioned step (Doctor's v16 repair refuses an unexpected table).
  it("installs only the session-key contract on a store that lacks it", () => {
    using database = openNodeSqliteDatabase(":memory:");
    ensureSessionKeyContractSchemaInTransaction(database);
    expect(
      database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all(),
    ).toEqual([{ name: "session_key_contract" }]);
  });

  it(`creates a fresh database at schema ${OPENCLAW_AGENT_SCHEMA_VERSION} with recipient authority`, () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env });

    expect(OPENCLAW_AGENT_SCHEMA_VERSION).toBe(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    expect(readSchemaMarkers(db)).toEqual({
      userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(hasRecipientAuthorityTable(db)).toBe(true);
    // Upstream's 40, 42, 43, 44 and 45 sit beneath recipient authority.
    for (const name of ["session_creation_operations", "agent_tool_usage"]) {
      expect(db.prepare("SELECT 1 AS n FROM sqlite_schema WHERE name = ?").get(name)).toEqual({
        n: 1,
      });
    }
    for (const [table, column] of [
      ["session_pending_inputs", "end_cause"],
      ["session_members", "access"],
      ["session_nodes", "archive_undo_marker"],
    ] as const) {
      expect(
        db.prepare("SELECT 1 AS n FROM pragma_table_info(?) WHERE name = ?").get(table, column),
      ).toEqual({ n: 1 });
    }
  });

  // The current schema without the continuation steps (51, 52), upstream's v50 report runs, its v48 archive
  // and its two unversioned additions must be upstream's captured v47 layout, the v45 SQLite DDL.
  it("derives upstream's captured SQLite layout by removing the continuation steps", () => {
    expect(
      schemaLayout(
        withoutAgentTrajectoryArchive(
          withoutAgentOptionalReferencesIndex(
            withoutAgentColdCleanupMarks(
              withoutAgentTranscriptReportRuns(
                withoutSessionRecipientAuthoritySchema(
                  withoutAgentContinuationLineageSchema(OPENCLAW_AGENT_SCHEMA_SQL),
                ),
              ),
            ),
          ),
        ),
      ),
    ).toBe(schemaLayout(readCapturedAgentSchema("openclaw-agent-schema-v45.sql")));
  });

  // Upstream's v48 and v49 stores share one SQLite layout (v49 changes PostgreSQL only); v50 adds the
  // report-runs tables. Each takes upstream's remaining steps first, then only the continuation
  // steps: 51 (authority) and 52 (lineage); a second run changes nothing.
  it.each([
    ["v48 trajectory-archive", AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION],
    ["v49 cache-projection", AGENT_CACHE_PROJECTION_SCHEMA_VERSION],
    ["v50 report-runs", AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION],
  ])("migrates upstream's %s database through the continuation steps alone", async (_, version) => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const upstreamSchema = withoutSessionRecipientAuthoritySchema(
      withoutAgentContinuationLineageSchema(OPENCLAW_AGENT_SCHEMA_SQL),
    );
    const databasePath = stageAgentDatabase(
      env,
      version < AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION
        ? withoutAgentTranscriptReportRuns(upstreamSchema)
        : upstreamSchema,
      version,
    );
    {
      const { DatabaseSync } = requireNodeSqlite();
      using database = new DatabaseSync(databasePath);
      database.exec(
        "INSERT INTO trajectory_archive_state (singleton, acknowledged_through, registered_through, backfill_complete) VALUES (1, 7, 9, 1)",
      );
    }
    const witness = () => {
      const { DatabaseSync } = requireNodeSqlite();
      using database = new DatabaseSync(databasePath, { readOnly: true });
      return captureOpenClawMigrationWitness(database, { role: "agent", agentId: "main" });
    };
    const original = witness();

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

    expect(readSchemaMarkers(migrated.db)).toEqual({
      userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(hasRecipientAuthorityTable(migrated.db)).toBe(true);
    expect(
      migrated.db
        .prepare(
          "SELECT acknowledged_through, registered_through, backfill_complete FROM trajectory_archive_state",
        )
        .all(),
    ).toEqual([{ acknowledged_through: 7, registered_through: 9, backfill_complete: 1 }]);
    expect(migrated.db.prepare("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    closeOpenClawAgentDatabasesForTest();
    expect(() => assertOpenClawMigrationWitnessPreserved(original, witness())).not.toThrow();
    const layout = () => {
      const { DatabaseSync } = requireNodeSqlite();
      using database = new DatabaseSync(databasePath, { readOnly: true });
      return {
        markers: readSchemaMarkers(database),
        schema: database
          .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
          .all(),
      };
    };
    const migratedLayout = layout();
    expect(
      AGENT_CONTINUATION_LINEAGE_TABLES.filter(
        (table) => !migratedLayout.schema.some(({ name }) => name === table),
      ),
    ).toEqual([]);

    await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();

    expect(layout()).toEqual(migratedLayout);
  });

  // Upstream's v50 store takes both continuation steps in one transaction: a refused commit leaves
  // its version, layout and rows exactly as they were.
  it.each(["commit", "rollback"])(
    "runs the continuation steps on upstream's v50 store atomically (%s)",
    async (outcome) => {
      await upstreamV50Fixture("upstream-v50.sqlite", async ({ database, migrate }) => {
        const layout = () =>
          rows(database, "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name");
        const before = { witness: agentWitness(database), layout: layout() };

        await migrate(outcome);

        expect(
          assertOpenClawMigrationWitnessPreserved(before.witness, agentWitness(database)),
        ).toEqual({ warnings: [] });
        if (outcome === "rollback") {
          expectVersion(database, AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION);
          expect(layout()).toEqual(before.layout);
          return;
        }
        expectVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION);
        const tables = new Set(
          rows(database, "SELECT name FROM sqlite_schema WHERE type = 'table'").map(({ name }) =>
            String(name),
          ),
        );
        expect(
          [RECIPIENT_AUTHORITY_TABLE, ...AGENT_CONTINUATION_LINEAGE_TABLES].filter(
            (table) => !tables.has(table),
          ),
        ).toEqual([]);
        expect(
          rows(database, "SELECT scope, key, value_json FROM cache_entries ORDER BY scope, key"),
        ).toEqual([
          { scope: "talk-client-voice-sessions", key: "voice", value_json: '{"status":"open"}' },
        ]);
      });
    },
  );

  it("publishes a strict SQLite floor when the recipient-authority step crosses", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-v45.sql"),
      AGENT_SEARCH_CASE_SCHEMA_VERSION,
    );
    {
      const { DatabaseSync } = requireNodeSqlite();
      using predecessor = new DatabaseSync(databasePath, { readOnly: true });
      expect(() =>
        assertCurrentAgentSchemaMetadata(
          readExistingAgentSchemaMeta(predecessor),
          "main",
          databasePath,
          AGENT_SEARCH_CASE_SCHEMA_VERSION,
        ),
      ).not.toThrow();
    }
    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    const metadata = readExistingAgentSchemaMeta(migrated.db);
    expect(
      migrated.db.prepare("SELECT min_reader FROM schema_meta WHERE meta_key = 'primary'").get(),
    ).toEqual({ min_reader: OPENCLAW_AGENT_SCHEMA_VERSION });
    expect(() =>
      assertCurrentAgentSchemaMetadata(
        metadata,
        "main",
        databasePath,
        AGENT_SEARCH_CASE_SCHEMA_VERSION,
      ),
    ).toThrow();
    expect(() =>
      assertCurrentAgentSchemaMetadata(
        metadata,
        "main",
        databasePath,
        OPENCLAW_AGENT_SCHEMA_VERSION,
      ),
    ).not.toThrow();
  });

  it("migrates a schema-24 database that lacks recipient authority", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageSchema24AgentDatabase(env);

    // Ordinary runtime opens refuse the older schema; migration is Doctor-owned.
    expect(() => openOpenClawAgentDatabase({ agentId: "main", env })).toThrow(
      /openclaw doctor --fix/u,
    );
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    const unchanged = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(readSchemaMarkers(unchanged)).toEqual({ userVersion: 24, schemaVersion: 24 });
      expect(hasRecipientAuthorityTable(unchanged)).toBe(false);
    } finally {
      unchanged.close();
    }

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

    expect(readSchemaMarkers(migrated.db)).toEqual({
      userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(
      migrated.db
        .prepare("SELECT name FROM pragma_table_info('session_recipient_authority') ORDER BY cid")
        .all(),
    ).toEqual([
      { name: "session_key" },
      { name: "epoch" },
      { name: "created_at" },
      { name: "updated_at" },
    ]);
    expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
    expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  // Upstream's 32-36 and 38 change only PostgreSQL. The exact captured SQLite v31 DDL is
  // therefore their 32-36 input, and v37 is the 37-38 input. Later steps run from these actual
  // predecessors, without inheriting v39's widened transcript CHECK or v44/v45 columns.
  it.each([32, 33, 34, 35, 36, 37, 38])(
    "adds recipient authority to upstream's schema-%i database",
    async (version) => {
      const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
      const priorSchema = readCapturedAgentSchema(
        version < 37 ? "openclaw-agent-schema-v31.sql" : "openclaw-agent-schema-v37.sql",
      );
      // The predecessor must be the bytes its historical SQLite writer emitted.
      expect(sha256Hex(priorSchema)).toBe(
        version < 37
          ? "57f4523156caf6b8446afbd95e0fede01f1c917771242cd05c61c1b48b7e157e"
          : "9ffa671518cafee606f88dd17bfdfa9792d9deece5f6773e3cae4de2c10fc84b",
      );
      stageAgentDatabase(env, priorSchema, version);

      const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

      expect(readSchemaMarkers(migrated.db)).toEqual({
        userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(hasRecipientAuthorityTable(migrated.db)).toBe(true);
      expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
      expect(migrated.db.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        migrated.db
          .prepare("SELECT count(*) AS n FROM session_transcript_cold_archive_chunks")
          .get(),
      ).toEqual({ n: 0 });
    },
  );

  // Re-run safety: the step keeps rows when its table exists, imports a legacy epoch once, and
  // never lets a legacy epoch replace existing authority.
  it("applies the recipient-authority step twice to a migrated database with one effect", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-v45.sql"),
      AGENT_SEARCH_CASE_SCHEMA_VERSION,
    );
    await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(databasePath);
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(AUTHORITY.sessionKey, AUTHORITY.epoch);
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 2)",
      )
      .run(
        "agent:main:late-epoch",
        "late",
        JSON.stringify({
          sessionId: "late",
          updatedAt: 2,
          recipientAuthorityEpoch: "77777777-7777-4777-8777-777777777777",
        }),
      );
    // A legacy epoch for a key that already has authority must not replace it.
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 3)",
      )
      .run(
        AUTHORITY.sessionKey,
        "retained",
        JSON.stringify({
          sessionId: "retained",
          updatedAt: 3,
          recipientAuthorityEpoch: "99999999-9999-4999-8999-999999999999",
        }),
      );
    const read = () => ({
      schema: database
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all(),
      authority: database
        .prepare("SELECT * FROM session_recipient_authority ORDER BY session_key")
        .all(),
      sessions: database
        .prepare(
          "SELECT session_key, entry_json, entry_valid FROM session_nodes ORDER BY session_key",
        )
        .all(),
    });
    const apply = () => {
      database.exec("BEGIN IMMEDIATE");
      migrateSessionRecipientAuthorityInTransaction(database);
      database.exec("COMMIT");
    };

    apply();
    const once = read();
    expect(once.authority).toEqual([
      expect.objectContaining({
        session_key: "agent:main:late-epoch",
        epoch: "77777777-7777-4777-8777-777777777777",
      }),
      { session_key: AUTHORITY.sessionKey, epoch: AUTHORITY.epoch, created_at: 1, updated_at: 2 },
    ]);
    expect(
      database
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(AUTHORITY.sessionKey),
    ).toEqual({ entry_json: JSON.stringify({ sessionId: "retained", updatedAt: 3 }) });
    apply();
    expect(read()).toEqual(once);
    expect(database.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });

  // Upstream's exact 39-45 DDL (test/fixtures/sqlite/README.md): each runs only its own later
  // upstream steps and then the authority step, and the witness keeps every retained row.
  it.each([39, 40, 41, 42, 43, 44, 45])(
    "migrates upstream's captured schema-%i database through the authority step",
    async (version) => {
      const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
      const databasePath = stageAgentDatabase(
        env,
        readCapturedAgentSchema(`openclaw-agent-schema-v${version}.sql`),
        version,
      );
      const witness = () => {
        const { DatabaseSync } = requireNodeSqlite();
        using database = new DatabaseSync(databasePath, { readOnly: true });
        return captureOpenClawMigrationWitness(database, { role: "agent", agentId: "main" });
      };
      const original = witness();

      const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

      expect(readSchemaMarkers(migrated.db)).toEqual({
        userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
      expect(
        migrated.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(CAPTURED_SESSION.sessionKey),
      ).toEqual({ entry_json: CAPTURED_SESSION.entryJson });
      expect(migrated.db.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      closeOpenClawAgentDatabasesForTest();
      expect(() => assertOpenClawMigrationWitnessPreserved(original, witness())).not.toThrow();
    },
  );

  // A current database crosses no step: the owner re-runs without touching authority or sessions.
  it("leaves a current recipient-authority database unchanged", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(resolveOpenClawAgentSqlitePath({ agentId: "main", env }));
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(AUTHORITY.sessionKey, AUTHORITY.epoch);
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
      )
      .run(CAPTURED_SESSION.sessionKey, "captured-session", CAPTURED_SESSION.entryJson);
    database.exec("UPDATE session_nodes SET entry_valid = 1");
    const read = () => ({
      markers: readSchemaMarkers(database),
      schema: database
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all(),
      authority: database.prepare("SELECT * FROM session_recipient_authority").all(),
      sessions: database
        .prepare("SELECT session_key, entry_json, entry_valid FROM session_nodes")
        .all(),
    });
    const before = read();
    expect(before.markers).toEqual({
      userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    });

    await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

    expect(read()).toEqual(before);
  });

  // Recipient authority adds no shape classifier: a marker above the shape its database holds is
  // refused by that version's own upstream schema check, before the authority step or any write.
  it.each([
    {
      shape: "a 39 holding upstream's 38 transcript payload CHECK",
      version: 39,
      ddl: () =>
        withoutAgentColdNavigation(readCapturedAgentSchema("openclaw-agent-schema-v39.sql")),
      refusal: /transcript_events/u,
    },
    {
      shape: "a 41 holding upstream's 40",
      version: 41,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v40.sql"),
      refusal: /session_transcript_active_event_facts/u,
    },
    {
      shape: "a 43 holding upstream's 42",
      version: 43,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v42.sql"),
      refusal: /session_pending_inputs/u,
    },
    {
      shape: "a 44 holding upstream's 43",
      version: 44,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v43.sql"),
      refusal: /session_members/u,
    },
    {
      shape: "a 45 holding upstream's 44",
      version: 45,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v44.sql"),
      refusal: /session_nodes/u,
    },
  ])("refuses $shape before any write", async ({ version, ddl, refusal }) => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(env, ddl(), version);
    const read = () => {
      const { DatabaseSync } = requireNodeSqlite();
      using database = new DatabaseSync(databasePath, { readOnly: true });
      return {
        markers: readSchemaMarkers(database),
        schema: database
          .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
          .all(),
        authority: hasRecipientAuthorityTable(database),
      };
    };
    const before = read();

    await expect(
      migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env }),
    ).rejects.toThrow(refusal);

    expect(read()).toEqual(before);
    expect(before).toMatchObject({ markers: { userVersion: version }, authority: false });
  });
});
