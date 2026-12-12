import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import { isExecCompletionInputProvenance } from "../../sessions/input-provenance.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "../../sessions/user-turn-transcript.message.js";
import type { SessionPendingInputReceipt } from "./session-history-read.types.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { SessionPendingInputReceipt as PendingInputCustodyReceipt } from "./session-pending-input-receipt.types.js";
import type {
  SessionPendingInput,
  SessionPendingInputCustodyRow,
  SessionPendingInputRow,
} from "./session-pending-input.types.js";

export function parseSessionPendingInputMessage(messageJson: string): PersistedUserTurnMessage {
  const value: unknown = JSON.parse(messageJson);
  if (asOptionalRecord(value)?.role !== "user") {
    throw new Error("Pending input has an invalid persisted user message");
  }
  // SAFETY: only typed admission writes this JSON; parsing preserves its canonical message shape.
  return value as PersistedUserTurnMessage;
}

/** Detach only the compact custody facts retained by a durable actor. */
export function projectSessionPendingInputCustody(
  row: SessionPendingInputRow | SessionPendingInputCustodyRow,
): SessionPendingInputCustodyRow {
  return {
    accepted_at: row.accepted_at,
    consumed_event_id: row.consumed_event_id,
    end_cause: row.end_cause,
    idempotency_key: row.idempotency_key,
    input_id: row.input_id,
    lifecycle_generation: row.lifecycle_generation,
    request_hash: row.request_hash,
    run_id: row.run_id,
    seq: row.seq,
    session_id: row.session_id,
    session_key: row.session_key,
    state: row.state,
  };
}

/** A host projection may narrow replay eligibility, never replace the accepted text. */
export function withPendingInputContextExclusion(
  accepted: PersistedUserTurnMessage,
  projection: unknown,
): PersistedUserTurnMessage {
  return accepted.excludeFromContext !== true &&
    asOptionalRecord(projection)?.excludeFromContext === true
    ? { ...accepted, excludeFromContext: true }
    : accepted;
}

/** Keep accepted bytes immutable; the stored turn supplies its model-context projection. */
export function pendingInputWithStoredProjection(
  admitted: PersistedUserTurnMessage,
  stored: unknown,
): PersistedUserTurnMessage {
  const message = withPendingInputContextExclusion(admitted, stored);
  const projection = readModelPromptProjection(stored);
  return projection === undefined
    ? message
    : (prepareModelPromptProjection(message, projection) ?? message);
}

export function resolvePendingInputRelocation(
  admitted: PersistedUserTurnMessage,
  source: unknown,
  copy: unknown,
): PersistedUserTurnMessage {
  const expected = pendingInputWithStoredProjection(admitted, source);
  const storedJson = JSON.stringify(source);
  if (storedJson !== JSON.stringify(expected) || storedJson !== JSON.stringify(copy)) {
    throw new Error("Pending input relocation does not match its admitted transcript entry");
  }
  return expected;
}

/** Kinds of result a producer stores for a chat; see `src/sessions/owed.ts`. */
export type OwedKind = "exec";

/** The owed kind of a stored pending-input message, or undefined for ordinary input. */
export function readOwedKind(messageJson: string): OwedKind | undefined {
  return asOptionalRecord(JSON.parse(messageJson))?.kind === "exec" ? "exec" : undefined;
}

/** Shipped pre-kind exec wakes can be saved for display, never used as authority. */
export function isOwedExecOutputForRetirement(message: PersistedUserTurnMessage): boolean {
  const kind = asOptionalRecord(message)?.kind;
  return (
    kind === "exec" ||
    (kind === undefined &&
      isExecCompletionInputProvenance(message.provenance) &&
      typeof message.idempotencyKey === "string" &&
      message.idempotencyKey.startsWith("exec:"))
  );
}

/** Adoption records the absence explicitly; other unavailable sources retain their own cause. */
export function isMissingOwedExecRequester(source: unknown): boolean {
  const value = asOptionalRecord(source);
  return source == null || (value?.kind === "unavailable" && value.reason === "no-source");
}

/**
 * A restage keeps an ordinary row's canonical bytes. An owed row takes the adopting turn's bytes
 * (a shared turn's joined text) and keeps its owed fields (kind, origin facts), so restart
 * recovery still knows it.
 */
export function restagePendingInputMessageJson(stored: string, next: string): string {
  const row = asOptionalRecord(JSON.parse(stored));
  if (!row || readOwedKind(stored) === undefined) {
    return stored;
  }
  const { kind, originFacts } = row;
  return JSON.stringify({ ...JSON.parse(next), kind, ...(originFacts ? { originFacts } : {}) });
}

/** Receipt for input a committed transcript already holds: it grants no execution. */
export function consumedPendingInputReceipt(
  inputId: string,
  message: PersistedUserTurnMessage,
  refusal: string,
  completion?: AgentRunTerminalOutcome,
): PendingInputCustodyReceipt {
  return {
    state: "consumed",
    inputId,
    message,
    ...(completion ? { completion } : {}),
    run: () => {
      throw new Error(refusal);
    },
    finish: () => {},
    release: () => {},
    relinquish: () => {},
  };
}

export function isFinalInputCompletion(outcome: AgentRunTerminalOutcome): boolean {
  return (
    outcome.activeSteer !== undefined ||
    outcome.reason === "completed" ||
    (outcome.reason === "cancelled" && outcome.stopReason !== "restart")
  );
}

/** Endings a channel redelivery or Doctor merge may treat as not deliberately retired. */
export function isRetryableSessionPendingInputEndCause(
  cause: SessionPendingInputRow["end_cause"],
): boolean {
  return cause == null || cause === "failed" || cause === "restart-unrecoverable";
}

export function readSessionPendingInputEndCause(
  row: Pick<SessionPendingInputRow, "end_cause">,
): SessionPendingInputEndCause | undefined {
  switch (row.end_cause) {
    case null:
    case undefined:
      return undefined;
    case "user-stop":
    case "delete":
    case "reset":
    case "revoked":
    case "restart-unrecoverable":
    case "overflow":
    case "policy-refused":
    case "failed":
      return row.end_cause;
    default:
      throw new Error("Pending input has an invalid end cause");
  }
}

export function projectSessionPendingInput(row: SessionPendingInputRow): SessionPendingInput {
  if (row.state !== "queued" && row.state !== "interrupted" && row.state !== "cancelled") {
    throw new Error("Pending input has an invalid disposition");
  }
  const endCause = readSessionPendingInputEndCause(row);
  return {
    id: row.input_id,
    runId: row.run_id,
    message: parseSessionPendingInputMessage(row.message_json),
    acceptedAt: row.accepted_at,
    state: row.state,
    ...(endCause ? { endCause } : {}),
  };
}

export function resolvePendingInputHistoryLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(20, Math.trunc(limit ?? 20)));
}

/** Select by stored byte sizes before either backend copies accepted message payloads. */
export function selectPendingInputHistoryPage(
  metadata: readonly { seq: number; serialized_bytes: number }[],
  limit: number,
): { selected: number[]; nextBefore: number | undefined } {
  const selected: number[] = [];
  let bytes = 0;
  for (const row of metadata) {
    if (selected.length === limit || bytes + row.serialized_bytes > MAX_PAYLOAD_BYTES) {
      break;
    }
    selected.push(row.seq);
    bytes += row.serialized_bytes;
  }
  if (metadata.length && !selected.length) {
    throw new Error("Stored pending input exceeds the Gateway payload limit");
  }
  return { selected, nextBefore: selected.length < metadata.length ? selected.at(-1) : undefined };
}

export function normalizePendingInputReceiptRunIds(runIds: readonly string[]): string[] {
  if (runIds.length > 50) {
    throw new Error("Pending input receipt lookup accepts at most 50 run IDs");
  }
  return [...new Set(runIds)];
}

export function projectPendingInputReceipts(
  rows: readonly Pick<SessionPendingInputRow, "run_id" | "consumed_event_id" | "state">[],
): SessionPendingInputReceipt[] {
  // A run ID is correlation, not unique authority. Ambiguous sources stay provisional.
  if (rows.length > 50 || new Set(rows.map((row) => row.run_id)).size !== rows.length) {
    throw new Error("Pending input receipt lookup has ambiguous source run IDs");
  }
  return rows.map((row) =>
    row.consumed_event_id == null
      ? row.state === "cancelled"
        ? { runId: row.run_id, state: "pending" as const, cancelled: true as const }
        : { runId: row.run_id, state: "pending" as const }
      : { runId: row.run_id, state: "consumed" as const, consumedByEventId: row.consumed_event_id },
  );
}
