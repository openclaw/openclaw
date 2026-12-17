import type { DatabaseEngineInput } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { migrateSqliteSchemaToStrict } from "openclaw/plugin-sdk/plugin-state-runtime";
import { openSqliteBackedEngineStore } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { logbookEngineSchema } from "./store-engine-schema.js";
import { LOGBOOK_SCHEMA_VERSION, SCHEMA } from "./store-schema.js";

export const LOGBOOK_SQLITE_BUSY_TIMEOUT_MS = 5_000;
const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "logbook.schema",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

export function createLogbookDatabase(dbPath: string, input?: DatabaseEngineInput) {
  return openSqliteBackedEngineStore({
    dbPath,
    input,
    schema: logbookEngineSchema,
    storeLabel: "Logbook",
    databaseLabel: "logbook",
    busyTimeoutMs: LOGBOOK_SQLITE_BUSY_TIMEOUT_MS,
    enableKyselyStatementCache: true,
    asyncStop: true,
    openSqlite: (anchor) => {
      if (getSqliteDatabaseAdmission(anchor, schemaAdmission)) {
        return;
      }
      const versionRow = anchor.prepare("PRAGMA user_version").get();
      const schemaVersion = Number(versionRow?.user_version ?? 0);
      if (schemaVersion > LOGBOOK_SCHEMA_VERSION) {
        throw new Error(
          `Logbook database uses newer schema version ${schemaVersion}; this build supports ${LOGBOOK_SCHEMA_VERSION}`,
        );
      }
      anchor.exec(SCHEMA);
      if (schemaVersion < LOGBOOK_SCHEMA_VERSION) {
        migrateSqliteSchemaToStrict(anchor, SCHEMA, { databaseLabel: dbPath });
        anchor.exec(`PRAGMA user_version = ${LOGBOOK_SCHEMA_VERSION};`);
      }
      publishSqliteDatabaseAdmission(anchor, schemaAdmission, true);
    },
  });
}
