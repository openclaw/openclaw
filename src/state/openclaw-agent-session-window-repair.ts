import type { DatabaseSync } from "node:sqlite";
import { deleteSessionTranscriptFtsRowsInTransaction } from "../config/sessions/session-transcript-fts.js";
import { releaseTranscriptRows } from "../config/sessions/transcript-v2-ranges.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { backupDoctorSqliteRepairSync } from "../infra/sqlite-index-recovery.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "./openclaw-agent-db-contract.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "./openclaw-agent-db-lease.js";
import {
  assertOpenClawAgentSchemaContains,
  getOpenClawAgentMigrationSchema,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-helpers.js";
import type { DB as OpenClawAgentKyselyDatabase } from "./openclaw-agent-db.generated.js";
import { resolveSchemaMigrationIntegrityTables } from "./schema-migration-integrity-tables.js";

/** Whether an agent migration validates session_windows, so orphan windows would block it. */
export function sessionWindowOrphansBlockMigration(migration: {
  foundVersion: number;
  supportedVersion: number;
  versionMigrationOnly?: boolean;
}): boolean {
  return (
    migration.foundVersion >= CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION - 1 &&
    migration.foundVersion < migration.supportedVersion &&
    resolveSchemaMigrationIntegrityTables({ kind: "agent", ...migration }).includes(
      "session_windows",
    )
  );
}

function orphanWindows(database: DatabaseSync) {
  return getNodeSqliteKysely<
    Pick<OpenClawAgentKyselyDatabase, "session_nodes" | "session_windows">
  >(database)
    .selectFrom("session_windows")
    .leftJoin("session_nodes", "session_nodes.session_key", "session_windows.session_key")
    .where("session_nodes.session_key", "is", null)
    .select("session_windows.session_id");
}

export function hasSessionWindowOrphans(database: DatabaseSync): boolean {
  return executeSqliteQueryTakeFirstSync(database, orphanWindows(database)) !== undefined;
}

/** `fullCheck: false` (automatic migrations) skips the full post-repair integrity scan. */
export function repairSessionWindowOrphans(
  database: DatabaseSync,
  pathname: string,
  assertCurrent: () => void,
  fullCheck: boolean,
): string[] {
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
  const db =
    getNodeSqliteKysely<Pick<OpenClawAgentKyselyDatabase, "session_nodes" | "session_windows">>(
      database,
    );
  const windows = orphanWindows(database);
  if (!executeSqliteQueryTakeFirstSync(database, windows)) {
    return [];
  }
  const backupPath = backupDoctorSqliteRepairSync(pathname, "session-window");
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
      const violations = database.prepare("PRAGMA foreign_key_check(session_windows);");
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
        releaseTranscriptRows(database, window.session_id);
        deleteSessionTranscriptFtsRowsInTransaction(database, window.session_id);
      }
      const deleted = executeSqliteQuerySync(
        database,
        db.deleteFrom("session_windows").where("session_id", "in", windows),
      );
      // foreign_keys is ON, so the DELETE itself enforces dependent keys.
      if (fullCheck) {
        assertSqliteIntegrity(database, pathname);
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
