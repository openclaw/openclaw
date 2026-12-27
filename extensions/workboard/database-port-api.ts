import type { DatabaseSync } from "node:sqlite";
import type { WorkboardDatabasePortApi } from "@openclaw/workboard-contract";
import type { DatabaseEngineInput } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  admitSqliteSchema,
  getAdmittedSqliteSchemaFacts,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { sessionLookupColumns } from "./src/session-key-migration.js";
import { createWorkboardDatabase } from "./src/sqlite-store-schema.js";
import { WORKBOARD_POSTGRES_V4 } from "./src/store-engine-schema.js";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./src/workboard-postgres-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_V4 } from "./src/workboard-schema.js";

class WorkboardPortSchemaError extends Error {}

function inspectWorkboardPortSource(db: DatabaseSync) {
  admitSqliteSchema(db);
  const userVersion = getAdmittedSqliteSchemaFacts(db)?.userVersion ?? 0;
  if (userVersion > SCHEMA_VERSION) {
    throw new WorkboardPortSchemaError(
      `schema version ${userVersion}; required at most ${SCHEMA_VERSION}`,
    );
  }
  const rows = db.prepare("SELECT id FROM workboard_schema_migrations").all();
  let version = 0;
  for (const row of rows) {
    const match = typeof row.id === "string" && /^schema-([1-9][0-9]*)$/.exec(row.id);
    if (!match || Number(match[1]) > SCHEMA_VERSION) {
      throw new WorkboardPortSchemaError(
        `unknown schema migration; required workboard schema ${SCHEMA_VERSION}`,
      );
    }
    version = Math.max(version, Number(match[1]));
  }
  return {
    version,
    migrationRequired: version < SCHEMA_VERSION,
    pendingColumns: {
      workboard_boards: version < 4 ? ["automation_job_id", "kind", "sessions_spec"] : [],
      ...(version < 5 ? sessionLookupColumns : {}),
    },
  };
}

function admitWorkboardPort(dbPath: string, input?: DatabaseEngineInput): void {
  createWorkboardDatabase(dbPath, undefined, input).close();
}
export const workboardDatabasePortApi: WorkboardDatabasePortApi<DatabaseSync, DatabaseEngineInput> =
  {
    postgres: WORKBOARD_POSTGRES_SCHEMA_SQL,
    version4: { postgres: WORKBOARD_POSTGRES_V4, sqlite: WORKBOARD_SCHEMA_V4 },
    inspectWorkboardPortSource,
    admitWorkboardPort,
    WorkboardPortSchemaError,
  };
