import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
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
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { SessionPendingInputReceipt as PendingInputCustodyReceipt } from "./session-pending-input-receipt.types.js";
import type {
  SessionPendingInput,
  SessionPendingInputCustodyRow,
  SessionPendingInputWorkerFacts,
  SessionPendingInputRow,
} from "./session-pending-input.types.js";

export function withoutPolicy(messageJson: string): string {
  const message = safeParseJsonRecord(messageJson);
  delete asOptionalRecord(message?.originFacts)?.sourcePolicy;
  return message ? JSON.stringify(message) : messageJson;
}

export function readReplacedPendingInput(
  row: SessionPendingInputRow | undefined,
): SessionPendingInputRow {
  if (row?.state !== "queued" || row.consumed_event_id !== null) {
    throw new SessionPendingInputCustodyError("The queued message is no longer waiting");
  }
  return row;
}

export function pendingInputWithdrawal(
  message: PersistedUserTurnMessage,
  endCause: SessionPendingInputEndCause,
) {
  return {
    state: "cancelled",
    end_cause: endCause,
    origin_source_json: null,
    message_json: withoutPolicy(JSON.stringify({ ...message, display: false })),
  } as const;
}

export function withdrawnPendingInput(row: SessionPendingInputRow): SessionPendingInputRow {
  const message = parseSessionPendingInputMessage(row.message_json);
  return { ...row, ...pendingInputWithdrawal(message, "delete") };
}

export function parseSessionPendingInputMessage(
  messageJson: string,
  locations?: SessionPendingInputWorkerFacts["redeliveredMedia"],
): PersistedUserTurnMessage {
  const value: unknown = JSON.parse(messageJson);
  if (asOptionalRecord(value)?.role !== "user") {
    throw new Error("Pending input has an invalid persisted user message");
  }
  if (locations) {
    const media = asOptionalRecord(asOptionalRecord(value)?.["__openclaw"])?.media;
    if (!Array.isArray(media) || media.length !== locations.length) {
      throw new Error("Pending input media changed before redelivery");
    }
    for (const [index, location] of locations.entries()) {
      if (!location) {
        continue;
      }
      const fact = asOptionalRecord(media[index]);
      if (!fact || typeof fact.path !== "string") {
        throw new Error("Pending input media is missing before redelivery");
      }
      fact.path = location.path;
      if (location.url === undefined) {
        delete fact.url;
      } else {
        fact.url = location.url;
      }
      if (location.workspaceDir === undefined) {
        delete fact.workspaceDir;
      } else {
        fact.workspaceDir = location.workspaceDir;
      }
    }
  }
  // SAFETY: only typed admission writes this JSON; parsing preserves its canonical message shape.
  return value as PersistedUserTurnMessage;
}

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

export function withPendingInputContextExclusion(
  accepted: PersistedUserTurnMessage,
  projection: unknown,
): PersistedUserTurnMessage {
  return accepted.excludeFromContext !== true &&
    asOptionalRecord(projection)?.excludeFromContext === true
    ? { ...accepted, excludeFromContext: true }
    : accepted;
}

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

export type OwedKind = "exec";

export function readOwedKind(messageJson: string): OwedKind | undefined {
  return asOptionalRecord(JSON.parse(messageJson))?.kind === "exec" ? "exec" : undefined;
}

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

export function isMissingOwedExecRequester(source: unknown): boolean {
  const value = asOptionalRecord(source);
  return source == null || (value?.kind === "unavailable" && value.reason === "no-source");
}

export function restagePendingInputMessageJson(stored: string, next: string): string {
  const row = asOptionalRecord(JSON.parse(stored));
  if (!row || readOwedKind(stored) === undefined) {
    return stored;
  }
  const { kind } = row;
  const update = asOptionalRecord(JSON.parse(next));
  const originFacts = asOptionalRecord(row.originFacts);
  const facts = asOptionalRecord(update?.originFacts);
  if (originFacts && facts?.sharedRuns === true) {
    originFacts.sharedRuns = true;
  }
  if (originFacts?.mcpTask === true && typeof facts?.mcpTaskImages === "string") {
    originFacts.mcpTaskImages = facts.mcpTaskImages;
  }
  return JSON.stringify({ ...update, kind, ...(originFacts ? { originFacts } : {}) });
}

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
