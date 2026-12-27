import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  openEngineStore,
  withEngineStoreAdmission,
  type EngineConnection,
  type DatabaseEngineInput,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  configureSqliteConnectionPragmas,
  migrateSqliteSchemaToStrict,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  assertReleaseTrialSettledForMigration,
  getSqliteDatabaseAdmission,
  openNodeSqliteDatabase,
  publishSqliteDatabaseAdmission,
  admitSqliteSchema,
  getAdmittedSqliteSchemaFacts,
  runSqliteImmediateTransactionSync,
  writeSqliteUserVersion,
  type SqliteDatabaseAdmissionKey,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { migrateSessionLookups } from "./session-key-migration.js";
import { workboardEngineSchema } from "./store-engine-schema.js";
import {
  SCHEMA_VERSION,
  WORKBOARD_SCHEMA_V4,
  WORKBOARD_LOOKUP_INDEXES,
} from "./workboard-schema.js";
export type WorkboardSqlConnection = EngineConnection;

const WORKBOARD_SQLITE_BUSY_TIMEOUT_MS = 5000;
const WORKBOARD_SQLITE_DIR_MODE = 0o700;
const WORKBOARD_SQLITE_FILE_MODE = 0o600;
const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "workboard.schema",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

function ensureWorkboardSchema(db: DatabaseSync): void {
  if (getSqliteDatabaseAdmission(db, schemaAdmission)) {
    return;
  }
  admitSqliteSchema(db);
  const version = getAdmittedSqliteSchemaFacts(db)?.userVersion;
  if (version === undefined || version > SCHEMA_VERSION) {
    throw new Error(
      `Cannot open Workboard SQLite schema ${version ?? "unknown"}; this build supports ${SCHEMA_VERSION}. Reopen with a compatible build or restore the matching pre-upgrade backup before downgrading.`,
    );
  }
  db.exec(WORKBOARD_SCHEMA_V4);
  const columns = new Set(
    db
      .prepare("SELECT * FROM workboard_boards LIMIT 0")
      .columns()
      .map((column) => column.name),
  );
  for (const column of ["automation_job_id", "kind", "sessions_spec"]) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE workboard_boards ADD COLUMN ${column} TEXT`);
    }
  }
  const applied = db.prepare("SELECT 1 FROM workboard_schema_migrations WHERE id = ?");
  const record = db.prepare(
    "INSERT OR IGNORE INTO workboard_schema_migrations (id, applied_at) VALUES (?, ?)",
  );
  const migrationId = "schema-" + SCHEMA_VERSION;
  const current = applied.get(migrationId);
  if (!current || version < SCHEMA_VERSION) {
    if (!current && !applied.get("schema-4")) {
      migrateSqliteSchemaToStrict(db, WORKBOARD_SCHEMA_V4, { databaseLabel: "workboard database" });
      record.run("schema-4", Date.now());
    }
    runSqliteImmediateTransactionSync(db, () => {
      migrateSessionLookups(db);
      db.exec(WORKBOARD_LOOKUP_INDEXES);
      record.run(migrationId, Date.now());
      writeSqliteUserVersion(db, SCHEMA_VERSION);
    });
  } else {
    db.exec(WORKBOARD_LOOKUP_INDEXES);
  }
  publishSqliteDatabaseAdmission(db, schemaAdmission, true);
}

function chmodIfExists(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    // SAFETY: chmodSync reports filesystem failures as Node errno exceptions.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

function hardenWorkboardDatabaseFiles(dbPath: string): void {
  fs.chmodSync(path.dirname(dbPath), WORKBOARD_SQLITE_DIR_MODE);
  chmodIfExists(dbPath, WORKBOARD_SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-wal`, WORKBOARD_SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-shm`, WORKBOARD_SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-journal`, WORKBOARD_SQLITE_FILE_MODE);
}

function prepareWorkboardDatabasePath(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: WORKBOARD_SQLITE_DIR_MODE });
  chmodIfExists(path.dirname(dbPath), WORKBOARD_SQLITE_DIR_MODE);
  if (!fs.existsSync(dbPath)) {
    fs.closeSync(fs.openSync(dbPath, "a", WORKBOARD_SQLITE_FILE_MODE));
  }
}

export function createWorkboardDatabase(
  dbPath: string,
  retainClose?: (close: () => void) => void,
  postgresInput?: DatabaseEngineInput,
): {
  db: WorkboardSqlConnection;
  close: () => void;
} {
  const stateDir = path.resolve(dbPath, "../../..");
  assertReleaseTrialSettledForMigration(
    path.resolve(dbPath) === path.join(stateDir, "plugins/workboard/workboard.sqlite")
      ? stateDir
      : undefined,
  );
  prepareWorkboardDatabasePath(dbPath);
  const db = openNodeSqliteDatabase(dbPath);
  let selected: EngineConnection | undefined;
  let maintenance: ReturnType<typeof configureSqliteConnectionPragmas> | undefined;
  let maintenanceClosed = false;
  let databaseClosed = false;
  const close = () => {
    if (selected && selected !== db) {
      selected.close();
    }
    if (!maintenanceClosed) {
      maintenance?.close();
      maintenanceClosed = true;
    }
    if (!databaseClosed) {
      db.close();
      databaseClosed = true;
    }
  };
  try {
    retainClose?.(close);
    selected = withEngineStoreAdmission(() =>
      openEngineStore({
        anchor: db,
        schema: workboardEngineSchema,
        input: postgresInput,
        beforeMigrate(database, fromVersion) {
          if (fromVersion === 4) {
            migrateSessionLookups(database);
          }
        },
        inspectSqlite: () => {
          admitSqliteSchema(db);
          const facts = getAdmittedSqliteSchemaFacts(db);
          if (!facts) {
            throw new Error("Workboard SQLite catalog admission is unavailable");
          }
          return {
            hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
            hasExistingData:
              [...facts.tables].some(
                (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
              ) ||
              facts.views.size > 0 ||
              facts.triggers.size > 0,
          };
        },
        prepareAnchor: () => {
          maintenance = configureSqliteConnectionPragmas(db, {
            busyTimeoutMs: resolveTimeoutMs(
              "database.sqlite.busy",
              WORKBOARD_SQLITE_BUSY_TIMEOUT_MS,
            ),
            checkpointIntervalMs: 0,
            databaseLabel: "workboard database",
            databasePath: dbPath,
            foreignKeys: true,
            synchronous: "NORMAL",
          });
        },
        openSqlite: () => ensureWorkboardSchema(db),
      }),
    );
    hardenWorkboardDatabaseFiles(dbPath);
    return { db: selected, close };
  } catch (error) {
    if (!retainClose) {
      try {
        if (selected && selected !== db) {
          selected.close();
        }
        maintenance?.close();
      } finally {
        db.close();
      }
    }
    throw error;
  }
}
