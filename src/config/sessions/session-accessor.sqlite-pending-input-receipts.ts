import type { SessionMessageEntry } from "../../agents/sessions/session-manager-types.js";
import {
  getPostgresPhysicalFacts,
  type PostgresPhysicalFacts,
} from "../../infra/database-engine/physical-facts.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  getAdmittedSqliteSchemaFacts,
  type SqliteSchemaFacts,
} from "../../infra/sqlite-schema-facts.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { hasPendingInputConsumptionColumn } from "../../state/openclaw-agent-pending-inputs-schema.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  getSessionKysely,
  type ResolvedTranscriptScope,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readTranscriptMessageByEventId } from "./session-accessor.sqlite-transcript-identity.js";
import { readActiveTranscriptPathInTransaction } from "./session-accessor.sqlite-transcript-parent.js";
import type { SessionPendingInputReceipt } from "./session-history-read.types.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import {
  normalizePendingInputReceiptRunIds,
  projectPendingInputReceipts,
} from "./session-pending-input-value.js";

type PendingInputScope = SessionAccessScope & { agentId: string; sessionId: string };
const receiptSchemas = new WeakMap<SqliteSchemaFacts | PostgresPhysicalFacts, boolean>();

/** The transcript transaction promotes or moves every source; a partial update rolls back. */
export function pointCollectedInputReceiptsAtEntry(
  db: EngineConnection,
  source:
    | { inputIds: readonly string[]; from: string | null }
    | { scope: ResolvedTranscriptScope; from: string; count?: number },
  to: string,
): void {
  const table = getSessionKysely(db).updateTable("session_pending_inputs");
  const update =
    "inputIds" in source
      ? table.where("input_id", "in", source.inputIds)
      : table
          .where("session_key", "=", source.scope.sessionKey)
          .where("session_id", "=", source.scope.sessionId);
  const { from } = source;
  const result = executeSqliteQuerySync(
    db,
    from === null
      ? update
          .set({ consumed_event_id: to, origin_source_json: null })
          .where("state", "=", "queued")
          .where("consumed_event_id", "is", null)
      : update.set({ consumed_event_id: to }).where("consumed_event_id", "=", from),
  );
  const count = "inputIds" in source ? source.inputIds.length : source.count;
  if (count !== undefined && result.numAffectedRows !== BigInt(count)) {
    throw new SessionPendingInputCustodyError(
      from === null
        ? "Collected input custody changed during transcript promotion"
        : "Collected input custody changed during transcript relocation",
    );
  }
}

export type ReadCopiedReceiptCounts = (
  db: EngineConnection,
  scope: ResolvedTranscriptScope,
  eventIds: string[],
) => ReadonlyMap<string, number>;

/** A released collection has no live owner. Its receipts follow only an unchanged active copy. */
export function moveCopiedCollectionReceipts(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  copies: ReadonlyMap<string, SessionMessageEntry>,
  readReceiptCounts?: ReadCopiedReceiptCounts,
) {
  if (!copies.size || !hasPendingInputConsumptionColumn(database.db)) {
    return;
  }
  // The worker narrows candidates after live custody has moved. The sync SDK
  // updates matching rows directly; it never enumerates historical receipts.
  const counts = readReceiptCounts?.(database.db, scope, [...copies.keys()]);
  if (counts?.size === 0) {
    return;
  }
  const active = new Set(
    readActiveTranscriptPathInTransaction(database, scope.sessionId).map(({ id }) => id),
  );
  for (const [from, copy] of copies) {
    if ((counts && !counts.has(from)) || active.has(from) || !active.has(copy.id)) {
      continue;
    }
    const stored = readTranscriptMessageByEventId(database, scope, from);
    if (JSON.stringify(stored?.message) === JSON.stringify(copy.message)) {
      pointCollectedInputReceiptsAtEntry(
        database.db,
        { scope, from, count: counts?.get(from) },
        copy.id,
      );
    }
  }
}

/** History-worker display reconciliation; these durable correlations never authorize replay. */
export function listSessionPendingInputReceipts(
  scope: PendingInputScope,
  options: { runIds: readonly string[] },
): SessionPendingInputReceipt[] {
  const runIds = normalizePendingInputReceiptRunIds(options.runIds);
  if (!runIds.length) {
    return [];
  }
  const resolved = resolveSqliteTranscriptScope(scope);
  const result = withOpenClawAgentDatabaseReadOnly((database) => {
    const schema =
      getAdmittedSqliteSchemaFacts(database.db) ?? getPostgresPhysicalFacts(database.db);
    if (!schema) {
      throw new Error("Pending input receipt reads require admitted schema facts");
    }
    let hasReceipts = receiptSchemas.get(schema);
    if (hasReceipts === undefined) {
      hasReceipts = hasPendingInputConsumptionColumn(database.db);
      receiptSchemas.set(schema, hasReceipts);
    }
    if (!hasReceipts) {
      return [];
    }
    const rows = executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("session_pending_inputs")
        .select(["run_id", "consumed_event_id", "state"])
        .where("session_key", "=", resolved.sessionKey)
        .where("session_id", "=", scope.sessionId)
        .where("run_id", "in", runIds)
        .orderBy("seq", "asc")
        .limit(51),
    ).rows;
    return projectPendingInputReceipts(rows);
  }, toDatabaseOptions(resolved));
  return result.found ? result.value : [];
}
