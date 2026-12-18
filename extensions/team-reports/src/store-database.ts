import type { DatabaseEngineInput } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { migrateSqliteSchemaToStrict } from "openclaw/plugin-sdk/plugin-state-runtime";
import { openSqliteBackedEngineStore } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { teamReportsEngineSchema } from "./store-engine-schema.js";
import { TEAM_REPORTS_SCHEMA_SQL, TEAM_REPORTS_SCHEMA_VERSION } from "./store-schema.js";

const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "teamReports.schema",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

export function openTeamReportsConnection(dbPath: string, input?: DatabaseEngineInput) {
  return openSqliteBackedEngineStore({
    dbPath,
    input,
    schema: teamReportsEngineSchema,
    storeLabel: "Team Reports",
    databaseLabel: "team-reports database",
    busyTimeoutMs: 5000,
    checkpointIntervalMs: 0,
    hardenFiles: true,
    enableKyselyStatementCache: true,
    admitPostgres: (db, fresh) => {
      if (fresh) {
        db.prepare("INSERT INTO team_reports_schema_migrations (id, applied_at) VALUES (?, ?)").run(
          `schema-${TEAM_REPORTS_SCHEMA_VERSION}`,
          Date.now(),
        );
      }
    },
    openSqlite: (anchor) => {
      if (getSqliteDatabaseAdmission(anchor, schemaAdmission)) {
        return;
      }
      anchor.exec(TEAM_REPORTS_SCHEMA_SQL);
      const query = getNodeSqliteKysely<{
        team_reports_schema_migrations: { id: string; applied_at: number };
      }>(anchor);
      const migration = executeSqliteQueryTakeFirstSync(
        anchor,
        query
          .selectFrom("team_reports_schema_migrations")
          .select("id")
          .where("id", "=", `schema-${TEAM_REPORTS_SCHEMA_VERSION}`),
      );
      if (!migration) {
        migrateSqliteSchemaToStrict(anchor, TEAM_REPORTS_SCHEMA_SQL, {
          databaseLabel: "team-reports database",
        });
        executeSqliteQuerySync(
          anchor,
          query
            .insertInto("team_reports_schema_migrations")
            .values({ id: `schema-${TEAM_REPORTS_SCHEMA_VERSION}`, applied_at: Date.now() })
            .onConflict((conflict) => conflict.column("id").doNothing()),
        );
      }
      publishSqliteDatabaseAdmission(anchor, schemaAdmission, true);
    },
  });
}
