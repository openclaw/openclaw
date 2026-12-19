import { randomUUID } from "node:crypto";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import {
  readLegacyMigrationReceiptFromDatabase,
  recordLegacyMigrationReceipt,
} from "../infra/state-migrations.receipts.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import {
  AGENT_DELETION_RECOVERY_SOURCE_KEY as SOURCE_KEY,
  AGENT_DELETION_RECONSTRUCTION_DESCRIPTION as DESCRIPTION,
  assertAgentDeletionRecoveryHoldsMatch,
  decodeHolds,
  readAgentDeletionRecoveryHolds,
  readReport,
  type RecoveryDatabase,
  type RecoveryReport,
  type AgentDeletionRecoveryHoldPredicate,
} from "./agent-deletion-journal-recovery.kernel.js";
import { invalidateAgentDeletionDiscovery } from "./agent-deletion-journal-status.js";
import type { HeldAgentDatabase } from "./agent-deletion-journal.types.js";
import { createOpenClawAgentDatabasePathMatcher } from "./openclaw-agent-db.paths.js";
import {
  assertAgentDeletionJournalAvailable,
  reconstructAgentDeletionJournalSchema,
} from "./openclaw-state-db-schema-additive.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { resolveOpenClawAgentDatabaseStoredPath } from "./openclaw-state-db.paths.js";

type RecoveryTables = Pick<DB, "migration_sources">;
type BackfillTables = Pick<
  DB,
  "agent_databases" | "agent_provenance" | "migration_sources" | "schema_meta"
>;

const JOURNAL_TABLE = "agent_deletion_journal";
const NODE_STARTUP_BACKFILL_SOURCE_KEY = "agent-deletion-journal-node-startup-backfill";
const NODE_STARTUP_BACKFILL_DESCRIPTION =
  "Node startup created the missing agent deletion journal for node-local state with no registered agent databases and no prior journal receipt. Created empty; no agent databases were held.";
export function assertAgentDeletionRecoveryAllowsMutation(
  database: RecoveryDatabase,
  pathname: string,
): void {
  assertAgentDeletionJournalAvailable(database.db);
  const samePath = createOpenClawAgentDatabasePathMatcher();
  const held = readAgentDeletionRecoveryHolds(database).find((entry) =>
    samePath(entry.path, pathname),
  );
  if (held) {
    throw new Error(
      `Agent database ${held.path} is held after deletion journal reconstruction. Run openclaw doctor --fix for explicit restoration guidance before repairing agent ${held.agentId}.`,
    );
  }
}

export function reconstructAgentDeletionJournal(
  database: RecoveryDatabase,
  held: readonly HeldAgentDatabase[],
  now = Date.now(),
): HeldAgentDatabase[] {
  const db = database.db;
  if (isPostgresSqlConnection(db)) {
    requireNativeDatabaseFile("postgres", "repair");
  }
  if (!database.db.isTransaction) {
    throw new Error("Agent deletion journal reconstruction requires a shared-state transaction.");
  }
  const previous = readReport(database);
  if (!reconstructAgentDeletionJournalSchema(db, database.path)) {
    return decodeHolds(database, previous?.held ?? []);
  }
  const missingJournal = held.filter(
    (target) =>
      !previous?.held.some(
        (entry) =>
          entry.agentId === normalizeAgentId(target.agentId) &&
          entry.path === resolveOpenClawAgentDatabaseStoredPath(database.path, target.path),
      ),
  );
  return recordAgentDeletionRecoveryHolds(database, held, { now, missingJournal });
}

export function recordAgentDeletionRecoveryHolds(
  database: RecoveryDatabase,
  held: readonly HeldAgentDatabase[],
  {
    now = Date.now(),
    description = DESCRIPTION,
    missingJournal = [],
    excludeMissingJournal = [],
  }: {
    now?: number;
    description?: string;
    missingJournal?: readonly HeldAgentDatabase[];
    excludeMissingJournal?: readonly HeldAgentDatabase[];
  } = {},
): HeldAgentDatabase[] {
  if (!database.db.isTransaction) {
    throw new Error("Agent deletion recovery requires a shared-state transaction.");
  }
  const previous = readReport(database);
  const encode = (target: HeldAgentDatabase) => ({
    agentId: normalizeAgentId(target.agentId),
    path: resolveOpenClawAgentDatabaseStoredPath(database.path, target.path),
  });
  const key = (entry: HeldAgentDatabase) => JSON.stringify([entry.agentId, entry.path]);
  const entries = new Map<string, HeldAgentDatabase>();
  for (const entry of [
    ...(previous?.held ?? []),
    ...held.filter((target) => !isReservedSystemAgentId(target.agentId)).map(encode),
  ]) {
    entries.set(key(entry), entry);
  }
  const missing = new Map<string, HeldAgentDatabase>();
  for (const entry of [...(previous?.missingJournal ?? []), ...missingJournal.map(encode)]) {
    if (entries.has(key(entry))) {
      missing.set(key(entry), entry);
    }
  }
  for (const entry of excludeMissingJournal.map(encode)) {
    missing.delete(key(entry));
  }
  const report: RecoveryReport = {
    ...previous,
    description,
    held: [...entries.values()],
    missingJournal: [...missing.values()],
  };
  recordLegacyMigrationReceipt(database.db, {
    sourceKey: SOURCE_KEY,
    migrationKind: SOURCE_KEY,
    sourcePath: database.path,
    targetTable: JOURNAL_TABLE,
    sourceSha256: null,
    sourceSizeBytes: null,
    sourceRecordCount: null,
    runId: `${SOURCE_KEY}:${randomUUID()}`,
    now,
    reportJson: JSON.stringify(report),
    upsert: true,
  });
  invalidateAgentDeletionDiscovery(database.db);
  sessionChanges.emit({ all: true, scope: "stores" }, database.db);
  return decodeHolds(database, report.held);
}

export function resolveAgentDeletionRecoveryHolds(
  database: RecoveryDatabase,
  agentId: string,
  targetPaths: readonly string[],
  predicate?: AgentDeletionRecoveryHoldPredicate,
): number {
  if (!database.db.isTransaction) {
    throw new Error("Agent deletion recovery resolution requires a shared-state transaction.");
  }
  const report = readReport(database);
  if (predicate) {
    assertAgentDeletionRecoveryHoldsMatch(decodeHolds(database, report?.held ?? []), predicate);
  }
  if (!report) {
    return 0;
  }
  const id = normalizeAgentId(agentId);
  const targets = new Set(
    targetPaths.map((pathname) => resolveOpenClawAgentDatabaseStoredPath(database.path, pathname)),
  );
  const held = report.held.filter((entry) => entry.agentId !== id || !targets.has(entry.path));
  const missingJournal = report.missingJournal?.filter(
    (entry) => entry.agentId !== id || !targets.has(entry.path),
  );
  const removed = report.held.length - held.length;
  if (removed > 0) {
    executeSqliteQuerySync(
      database.db,
      getNodeSqliteKysely<RecoveryTables>(database.db)
        .updateTable("migration_sources")
        .set({ report_json: JSON.stringify({ ...report, held, missingJournal }) })
        .where("source_key", "=", SOURCE_KEY),
    );
    invalidateAgentDeletionDiscovery(database.db);
    sessionChanges.emit({ all: true, scope: "stores" }, database.db);
  }
  return removed;
}

export function needsAgentDeletionJournalBackfillForNodeStartup(db: EngineConnection): boolean {
  if (
    isPostgresSqlConnection(db) ||
    tableExists(db, JOURNAL_TABLE) ||
    !tableExists(db, "migration_sources") ||
    !tableExists(db, "schema_meta") ||
    !tableExists(db, "agent_databases")
  ) {
    return false;
  }
  const tables = getNodeSqliteKysely<BackfillTables>(db);
  const metadata = executeSqliteQueryTakeFirstSync(
    db,
    tables.selectFrom("schema_meta").selectAll().where("meta_key", "=", "primary"),
  );
  if (metadata?.role !== "global" || metadata.agent_id !== null) {
    return false;
  }
  const registered = executeSqliteQueryTakeFirstSync(
    db,
    tables.selectFrom("agent_databases").select("agent_id").limit(1),
  );
  const provenance = tableExists(db, "agent_provenance")
    ? executeSqliteQueryTakeFirstSync(
        db,
        tables.selectFrom("agent_provenance").select("agent_id").limit(1),
      )
    : undefined;
  const journalReceipt = executeSqliteQueryTakeFirstSync(
    db,
    tables
      .selectFrom("migration_sources")
      .select("source_key")
      .where("target_table", "=", JOURNAL_TABLE)
      .limit(1),
  );
  return (
    !registered &&
    !provenance &&
    !journalReceipt &&
    readLegacyMigrationReceiptFromDatabase(db, SOURCE_KEY) === null &&
    readLegacyMigrationReceiptFromDatabase(db, NODE_STARTUP_BACKFILL_SOURCE_KEY) === null
  );
}

export function backfillMissingAgentDeletionJournalForNodeStartup(
  database: RecoveryDatabase,
  now = Date.now(),
): boolean {
  if (isPostgresSqlConnection(database.db)) {
    return false;
  }
  if (!database.db.isTransaction) {
    throw new Error("Agent deletion journal backfill requires a shared-state transaction.");
  }
  if (
    !needsAgentDeletionJournalBackfillForNodeStartup(database.db) ||
    !reconstructAgentDeletionJournalSchema(database.db, database.path)
  ) {
    return false;
  }
  recordLegacyMigrationReceipt(database.db, {
    sourceKey: NODE_STARTUP_BACKFILL_SOURCE_KEY,
    migrationKind: NODE_STARTUP_BACKFILL_SOURCE_KEY,
    sourcePath: database.path,
    targetTable: JOURNAL_TABLE,
    sourceSha256: null,
    sourceSizeBytes: null,
    sourceRecordCount: null,
    runId: `${NODE_STARTUP_BACKFILL_SOURCE_KEY}:${randomUUID()}`,
    now,
    reportJson: JSON.stringify({
      description: NODE_STARTUP_BACKFILL_DESCRIPTION,
      held: [],
    }),
    upsert: true,
  });
  invalidateAgentDeletionDiscovery(database.db);
  return true;
}
