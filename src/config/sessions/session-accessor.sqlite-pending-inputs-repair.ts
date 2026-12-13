import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  ensureSessionInputCompletionsSchema,
  ensureSessionPendingInputsSchema,
  SESSION_INPUT_COMPLETIONS_TABLE,
  SESSION_PENDING_INPUTS_TABLE,
} from "../../state/openclaw-agent-pending-inputs-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { readSessionPendingInputByKey } from "./session-accessor.sqlite-pending-inputs.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import {
  isFinalInputCompletion,
  isRetryableSessionPendingInputEndCause,
} from "./session-pending-input-value.js";

type PendingInputDatabase = Pick<OpenClawAgentDatabase, "db" | "path">;

/** Canonical repair preserves accepted text without transferring its old execution authority. */
export function copySessionPendingInputsForRepair(
  source: PendingInputDatabase,
  destination: PendingInputDatabase,
  sourceKeys: readonly string[],
  canonicalKey: string,
): void {
  if (!sourceKeys.length || !tableExists(source.db, SESSION_PENDING_INPUTS_TABLE)) {
    return;
  }
  const db = getSessionKysely(destination.db);
  if (source.db === destination.db) {
    ensureSessionPendingInputsSchema(destination.db);
    executeSqliteQuerySync(
      destination.db,
      db
        .updateTable("session_pending_inputs")
        .set((eb) => ({
          session_key: canonicalKey,
          end_cause: eb
            .case()
            .when("consumed_event_id", "is", null)
            .then(eb.fn.coalesce("end_cause", eb.val("restart-unrecoverable")))
            .else(eb.ref("end_cause"))
            .end(),
          origin_source_json: null,
          state: eb
            .case()
            .when("state", "=", "cancelled")
            .then("cancelled")
            .else("interrupted")
            .end(),
        }))
        .where("session_key", "in", sourceKeys),
    );
    return;
  }
  const rows = iterateSqliteQuerySync(
    source.db,
    getSessionKysely(source.db)
      .selectFrom("session_pending_inputs")
      .selectAll()
      .where("session_key", "in", sourceKeys)
      .orderBy("seq", "asc"),
  );
  let initialized = false;
  for (const row of rows) {
    if (!initialized) {
      ensureSessionPendingInputsSchema(destination.db);
      initialized = true;
    }
    const existing = readSessionPendingInputByKey(
      destination,
      { sessionKey: canonicalKey, sessionId: row.session_id },
      row.idempotency_key,
    );
    if (existing) {
      if (
        existing.request_hash !== row.request_hash ||
        existing.message_json !== row.message_json ||
        existing.run_id !== row.run_id ||
        (existing.consumed_event_id != null &&
          row.consumed_event_id != null &&
          existing.consumed_event_id !== row.consumed_event_id)
      ) {
        throw new Error("Canonical repair found conflicting accepted inputs");
      }
      const consumedEventId = existing.consumed_event_id ?? row.consumed_event_id ?? null;
      executeSqliteQuerySync(
        destination.db,
        db
          .updateTable("session_pending_inputs")
          .set({
            consumed_event_id: consumedEventId,
            // A deliberate retirement in either copy must not become retryable.
            end_cause:
              (isRetryableSessionPendingInputEndCause(existing.end_cause)
                ? row.end_cause
                : undefined) ??
              existing.end_cause ??
              (consumedEventId === null ? "restart-unrecoverable" : null),
            origin_source_json: null,
            state:
              existing.state === "cancelled" || row.state === "cancelled"
                ? "cancelled"
                : "interrupted",
          })
          .where("input_id", "=", existing.input_id),
      );
      continue;
    }
    const { seq: _seq, ...record } = row;
    executeSqliteQuerySync(
      destination.db,
      db.insertInto("session_pending_inputs").values({
        ...record,
        session_key: canonicalKey,
        state: row.state === "cancelled" ? "cancelled" : "interrupted",
        end_cause:
          row.end_cause ?? (row.consumed_event_id == null ? "restart-unrecoverable" : null),
        origin_source_json: null,
      }),
    );
  }
}

export class UnreadableInputCompletionError extends Error {}

function isFinalRepairReceipt(json: string): boolean {
  const outcome = safeParseJsonRecord(json);
  if (!outcome) {
    throw new UnreadableInputCompletionError("Doctor could not read a saved input result.");
  }
  // SAFETY: completion writers store typed outcomes; repair only compares their finality.
  return isFinalInputCompletion(outcome as AgentRunTerminalOutcome);
}

/** Transfer terminal facts without transferring the old admission's execution authority. */
export function copySessionInputCompletionsForRepair(
  source: PendingInputDatabase,
  destination: PendingInputDatabase,
  sourceKeys: readonly string[],
  canonicalKey: string,
): void {
  if (!sourceKeys.length || !tableExists(source.db, SESSION_INPUT_COMPLETIONS_TABLE)) {
    return;
  }
  const db = getSessionKysely(destination.db);
  if (source.db === destination.db) {
    // Rekey the same physical receipt without replacing any terminal fact.
    executeSqliteQuerySync(
      destination.db,
      db
        .updateTable("session_input_completions")
        .set({ session_key: canonicalKey })
        .where("session_key", "in", sourceKeys),
    );
    return;
  }
  const rows = iterateSqliteQuerySync(
    source.db,
    getSessionKysely(source.db)
      .selectFrom("session_input_completions")
      .selectAll()
      .where("session_key", "in", sourceKeys),
  );
  let initialized = false;
  for (const row of rows) {
    if (!initialized) {
      ensureSessionInputCompletionsSchema(destination.db);
      initialized = true;
    }
    // Conflict identity excludes session_key: another logical owner must never
    // be overwritten just because it shares the physical generation/input key.
    const existing = executeSqliteQueryTakeFirstSync(
      destination.db,
      db
        .selectFrom("session_input_completions")
        .selectAll()
        .where("session_id", "=", row.session_id)
        .where("idempotency_key", "=", row.idempotency_key),
    );
    if (existing) {
      if (
        existing.session_key !== canonicalKey ||
        existing.run_id !== row.run_id ||
        existing.request_hash !== row.request_hash
      ) {
        throw new Error("Canonical repair found conflicting input completions");
      }
      // A Stop is final even though it is not successful. Never replace a final
      // destination receipt with an older/retryable source attempt.
      if (isFinalRepairReceipt(existing.outcome_json)) {
        continue;
      }
      if (!isFinalRepairReceipt(row.outcome_json) && existing.completed_at >= row.completed_at) {
        continue;
      }
    }
    const canonical = { ...row, session_key: canonicalKey };
    executeSqliteQuerySync(
      destination.db,
      db
        .insertInto("session_input_completions")
        .values(canonical)
        .onConflict((conflict) =>
          conflict.columns(["session_id", "idempotency_key"]).doUpdateSet(canonical),
        ),
    );
  }
}

export function readSessionInputArtifactRows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  const db = getSessionKysely(database.db);
  return {
    pendingInputs: tableExists(database.db, SESSION_PENDING_INPUTS_TABLE)
      ? iterateSqliteQuerySync(
          database.db,
          db
            .selectFrom("session_pending_inputs")
            .selectAll()
            .where("session_id", "=", sessionId)
            .orderBy("seq"),
        )
      : [],
    inputCompletions: tableExists(database.db, SESSION_INPUT_COMPLETIONS_TABLE)
      ? iterateSqliteQuerySync(
          database.db,
          db
            .selectFrom("session_input_completions")
            .selectAll()
            .where("session_id", "=", sessionId)
            .orderBy("idempotency_key"),
        )
      : [],
  };
}
