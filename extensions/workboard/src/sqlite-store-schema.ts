import type { DatabaseSync } from "node:sqlite";
import type {
  DatabaseEngineInput,
  EngineConnection,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { migrateSqliteSchemaToStrict } from "openclaw/plugin-sdk/plugin-state-runtime";
import { openSqliteBackedEngineStore } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { workboardEngineSchema } from "./store-engine-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_SQL } from "./workboard-schema.js";
export type WorkboardSqlConnection = EngineConnection;

const WORKBOARD_SQLITE_BUSY_TIMEOUT_MS = 5000;
const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "workboard.schema",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

function ensureWorkboardSchema(db: DatabaseSync): void {
  if (getSqliteDatabaseAdmission(db, schemaAdmission)) {
    return;
  }
  db.exec(WORKBOARD_SCHEMA_SQL);
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(workboard_boards)")
      .all()
      .flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
  );
  for (const column of ["automation_job_id", "kind", "sessions_spec"]) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE workboard_boards ADD COLUMN ${column} TEXT`);
    }
  }
  const migrationId = `schema-${SCHEMA_VERSION}`;
  const current = db
    .prepare("SELECT 1 AS found FROM workboard_schema_migrations WHERE id = ?")
    .get(migrationId);
  if (!current) {
    migrateSqliteSchemaToStrict(db, WORKBOARD_SCHEMA_SQL, {
      databaseLabel: "workboard database",
    });
    db.prepare(
      "INSERT OR IGNORE INTO workboard_schema_migrations (id, applied_at) VALUES (?, ?)",
    ).run(migrationId, Date.now());
  }
  publishSqliteDatabaseAdmission(db, schemaAdmission, true);
}

export function createWorkboardDatabase(
  dbPath: string,
  retainClose?: (close: () => void) => void,
  postgresInput?: DatabaseEngineInput,
): {
  db: WorkboardSqlConnection;
  close: () => void;
} {
  return openSqliteBackedEngineStore({
    dbPath,
    schema: workboardEngineSchema,
    input: postgresInput,
    storeLabel: "Workboard",
    databaseLabel: "workboard database",
    busyTimeoutMs: WORKBOARD_SQLITE_BUSY_TIMEOUT_MS,
    checkpointIntervalMs: 0,
    hardenFiles: true,
    retainClose,
    openSqlite: ensureWorkboardSchema,
  });
}
