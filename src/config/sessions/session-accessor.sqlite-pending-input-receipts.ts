import type { Compilable } from "kysely";
import type { SessionMessageEntry } from "../../agents/sessions/session-manager-types.js";
import { jsonObjectTextEntries } from "../../infra/database-engine/json-values.js";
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
function updateCollectedInputReceipts(
  db: EngineConnection,
  update: Compilable,
  expectedCount: number | undefined,
  operation: "promotion" | "relocation",
): void {
  const result = executeSqliteQuerySync(db, update);
  if (expectedCount !== undefined && result.numAffectedRows !== BigInt(expectedCount)) {
    throw new SessionPendingInputCustodyError(
      `Collected input custody changed during transcript ${operation}`,
    );
  }
}

export function pointCollectedInputReceiptsAtEntry(
  db: EngineConnection,
  source: { inputIds: readonly string[]; from: string | null },
  to: string,
): void {
  const update = getSessionKysely(db)
    .updateTable("session_pending_inputs")
    .where("input_id", "in", source.inputIds);
  updateCollectedInputReceipts(
    db,
    source.from === null
      ? update
          .set({ consumed_event_id: to, origin_source_json: null })
          .where("state", "=", "queued")
          .where("consumed_event_id", "is", null)
      : update.set({ consumed_event_id: to }).where("consumed_event_id", "=", source.from),
    source.inputIds.length,
    source.from === null ? "promotion" : "relocation",
  );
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
  const moves = new Map<string, string>();
  let count = 0;
  for (const [from, copy] of copies) {
    if ((counts && !counts.has(from)) || active.has(from) || !active.has(copy.id)) {
      continue;
    }
    const stored = readTranscriptMessageByEventId(database, scope, from);
    if (JSON.stringify(stored?.message) === JSON.stringify(copy.message)) {
      moves.set(from, copy.id);
      count += counts?.get(from) ?? 0;
    }
  }
  if (!moves.size) {
    return;
  }
  // Materialize the old-to-new map once. The IN predicate scans the session's
  // receipts once, and only matching rows need a destination lookup.
  const update = getSessionKysely(database.db)
    .with(
      (cte) => cte("moves").materialized(),
      (qb) =>
        qb
          .selectFrom(
            jsonObjectTextEntries(database.db, JSON.stringify(Object.fromEntries(moves))).as("m"),
          )
          .select(["m.key", "m.value"]),
    )
    .updateTable("session_pending_inputs")
    .where("session_key", "=", scope.sessionKey)
    .where("session_id", "=", scope.sessionId)
    .where("consumed_event_id", "in", (eb) => eb.selectFrom("moves").select("key"))
    .set((eb) => ({
      consumed_event_id: eb
        .selectFrom("moves")
        .select("value")
        .whereRef("moves.key", "=", "session_pending_inputs.consumed_event_id"),
    }));
  updateCollectedInputReceipts(database.db, update, counts ? count : undefined, "relocation");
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
    const receipts = projectPendingInputReceipts(rows);
    const pendingRunIds = new Set(rows.map((row) => row.run_id));
    const missing = runIds.filter((runId) => !pendingRunIds.has(runId));
    if (missing.length === 0) {
      return receipts;
    }
    // Direct promotion retires the pending row; its canonical user identity remains.
    const committed = new Map(
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .selectFrom("transcript_event_identities as identity")
          .innerJoin("session_windows as window", "window.session_id", "identity.session_id")
          .select(["identity.message_idempotency_key", "identity.event_id"])
          .where("window.session_key", "=", resolved.sessionKey)
          .where("identity.session_id", "=", scope.sessionId)
          .where(
            "identity.message_idempotency_key",
            "in",
            missing.map((runId) => `${runId}:user`),
          ),
      ).rows.map((row) => [row.message_idempotency_key, row.event_id] as const),
    );
    for (const runId of missing) {
      const eventId = committed.get(`${runId}:user`);
      if (eventId) {
        receipts.push({ runId, state: "consumed", consumedByEventId: eventId });
      }
    }
    return receipts;
  }, toDatabaseOptions(resolved));
  return result.found ? result.value : [];
}
