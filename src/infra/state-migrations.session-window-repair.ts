import type { DatabaseSync } from "node:sqlite";
import { deleteSessionTranscriptFtsRowsInTransaction } from "../config/sessions/session-transcript-fts.js";
import {
  CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "../state/openclaw-agent-db-contract.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "../state/openclaw-agent-db-lease.js";
import { assertAgentDatabaseMaintenanceAuthority } from "../state/openclaw-agent-db-maintenance-authority.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import {
  assertOpenClawAgentSchemaContains,
  getOpenClawAgentMigrationSchema,
  readExistingAgentSchemaMeta,
} from "../state/openclaw-agent-db-schema-helpers.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { backupDoctorSqliteRepair } from "./sqlite-index-recovery.js";
import { assertSqliteIntegrity } from "./sqlite-integrity.js";
import { SqliteSchemaMismatchError } from "./sqlite-schema-issues.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import type { AgentDatabaseMigrationTarget } from "./state-migrations.media-persistence-targets.js";

/** `fullCheck: false` (automatic migrations) validates only session_windows and its dependents. */
export async function repairDoctorSessionWindowOrphans(
  database: DatabaseSync,
  pathname: string,
  assertCurrent: () => void,
  fullCheck: boolean,
): Promise<string[]> {
  assertCurrent();
  const schemaVersion = readSqliteUserVersion(database);
  if (
    schemaVersion > OPENCLAW_AGENT_SCHEMA_VERSION ||
    schemaVersion < CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION - 1
  ) {
    return [];
  }
  if (readExistingAgentSchemaMeta(database)?.schemaVersion !== schemaVersion) {
    throw new SqliteSchemaMismatchError(
      `Agent schema markers disagree for ${pathname}; stop the Gateway and preserve the state directory. Restore a verified backup into a fresh directory with openclaw backup restore <archive.tar.gz> --target <fresh-directory>, or see https://docs.openclaw.ai/cli/update/repair-and-recovery#agent-schema-markers-disagree.`,
    );
  }
  assertOpenClawAgentSchemaContains(
    database,
    pathname,
    getOpenClawAgentMigrationSchema(schemaVersion),
    "current",
    true,
  );
  database.exec("PRAGMA foreign_keys = ON;");
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  const windows = db
    .selectFrom("session_windows")
    .leftJoin("session_nodes", "session_nodes.session_key", "session_windows.session_key")
    .where("session_nodes.session_key", "is", null)
    .select("session_windows.session_id");
  if (!executeSqliteQueryTakeFirstSync(database, windows)) {
    return [];
  }
  const backupPath = await backupDoctorSqliteRepair(pathname, "session-window");
  assertCurrent();
  return runSqliteImmediateTransactionSync(
    database,
    () => {
      assertCurrent();
      if (!executeSqliteQueryTakeFirstSync(database, windows)) {
        return [];
      }
      assertCurrent();
      const foreignKeys = database.prepare("PRAGMA foreign_key_list(session_windows);");
      foreignKeys.setReadBigInts(true);
      const keys = foreignKeys.all();
      const nodeKey = keys.find(
        (key) =>
          key.table === "session_nodes" &&
          key.from === "session_key" &&
          key.to === "session_key" &&
          key.on_delete === "CASCADE",
      );
      const nodeKeyId =
        nodeKey && keys.filter((key) => key.id === nodeKey.id).length === 1
          ? nodeKey.id
          : undefined;
      const violations = database.prepare(
        fullCheck ? "PRAGMA foreign_key_check;" : "PRAGMA foreign_key_check(session_windows);",
      );
      violations.setReadBigInts(true);
      for (const violation of violations.iterate()) {
        if (
          violation.table !== "session_windows" ||
          violation.parent !== "session_nodes" ||
          violation.fkid !== nodeKeyId
        ) {
          if (fullCheck) {
            assertSqliteIntegrity(database, pathname);
          }
          throw new Error(
            `Unexpected session_windows foreign key violation in ${pathname}; run openclaw doctor.`,
          );
        }
      }
      invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
      assertCurrent();
      for (const window of iterateSqliteQuerySync(database, windows)) {
        deleteSessionTranscriptFtsRowsInTransaction(database, window.session_id);
      }
      const deleted = executeSqliteQuerySync(
        database,
        db.deleteFrom("session_windows").where("session_id", "in", windows),
      );
      if (fullCheck) {
        assertSqliteIntegrity(database, pathname);
      } else {
        const dependents = database
          .prepare(
            `SELECT DISTINCT m.name AS name FROM sqlite_schema AS m, pragma_foreign_key_list(m.name) AS f WHERE m.type = 'table' AND f."table" = 'session_windows'`,
          )
          .all();
        for (const table of ["session_windows", ...dependents.map(({ name }) => String(name))]) {
          if (database.prepare(`PRAGMA foreign_key_check("${table}")`).all().length > 0) {
            throw new Error(
              `Orphan session window recovery left ${table} foreign key violations in ${pathname}.`,
            );
          }
        }
      }
      return [
        `Saved pre-repair SQLite backup: ${backupPath}`,
        `Removed ${deleted.numAffectedRows} orphan session window(s) from ${pathname}; their dependent history remains in the backup.`,
      ];
    },
    {
      databaseLabel: pathname,
      operationLabel: "session.orphan-window-repair",
      withCommit: (commit) => {
        assertCurrent();
        commit();
      },
    },
  );
}

export async function repairDoctorSessionWindowsBeforeMigration(params: {
  env: NodeJS.ProcessEnv;
  targets: readonly AgentDatabaseMigrationTarget[];
  fullCheck: boolean;
}): Promise<string[]> {
  return withAgentDatabaseMaintenanceLease(
    { env: params.env, schemaPolicy: "existing", processBound: true },
    async (maintenance) => {
      const changes: string[] = [];
      for (const target of params.targets) {
        assertAgentDatabaseMaintenanceAuthority(maintenance);
        const pathname = target.path;
        const database = openNodeSqliteDatabase(pathname);
        try {
          const assertCurrent = () => {
            assertAgentDatabaseMaintenanceAuthority(maintenance);
            assertOpenClawAgentDatabaseOwner(database, { agentId: target.agentId, pathname });
          };
          changes.push(
            ...(await repairDoctorSessionWindowOrphans(
              database,
              pathname,
              assertCurrent,
              params.fullCheck,
            )),
          );
        } finally {
          database.close();
        }
      }
      return changes;
    },
  );
}
