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
import { hasPendingInputConsumptionColumn } from "../../state/openclaw-agent-pending-inputs-schema.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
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
  sourceIds: readonly string[],
  from: string | null,
  to: string,
): void {
  const update = getSessionKysely(db)
    .updateTable("session_pending_inputs")
    .where("input_id", "in", sourceIds);
  const result = executeSqliteQuerySync(
    db,
    from === null
      ? update
          .set({ consumed_event_id: to, origin_source_json: null })
          .where("state", "=", "queued")
          .where("consumed_event_id", "is", null)
      : update.set({ consumed_event_id: to }).where("consumed_event_id", "=", from),
  );
  if (result.numAffectedRows !== BigInt(sourceIds.length)) {
    throw new SessionPendingInputCustodyError(
      from === null
        ? "Collected input custody changed during transcript promotion"
        : "Collected input custody changed during transcript relocation",
    );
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
