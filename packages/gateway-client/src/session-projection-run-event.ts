import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as readNonemptyString } from "@openclaw/normalization-core/string-coerce";
import { mergeChatStreamMessage } from "./chat-stream-message.js";
import {
  reduceSessionProjection,
  type SessionProjectionEvent,
  type SessionProjectionRun,
  type SessionProjectionScope,
  type SessionProjectionState,
} from "./session-projection.js";

export type SessionProjectionGatewayRunEvent = {
  state?: unknown;
  yielded?: unknown;
  suppressErrorNotice?: unknown;
  seq?: unknown;
  deltaText?: unknown;
  replace?: unknown;
} & Partial<Record<"runId" | "message" | "stopReason" | "errorKind" | "errorMessage", unknown>>;

export type SessionProjectionRunTransition = {
  projection: SessionProjectionState;
  previousRun: SessionProjectionRun | undefined;
  currentRun: SessionProjectionRun | undefined;
};

export function reduceSessionProjectionRunEvent(
  projection: SessionProjectionState,
  event: SessionProjectionGatewayRunEvent,
  scope: SessionProjectionScope = {},
  eventSeq?: number,
): SessionProjectionRunTransition | null {
  const runId = readNonemptyString(event.runId);
  if (
    !runId ||
    typeof event.state !== "string" ||
    !["delta", "final", "error", "aborted"].includes(event.state)
  ) {
    return null;
  }
  const message =
    event.state === "delta"
      ? mergeChatStreamMessage(projection.runs[runId]?.message, event)
      : event.message;
  const stopReason =
    readNonemptyString(event.stopReason) ??
    (isRecord(message) ? readNonemptyString(message.stopReason) : null);
  const errorKind = readNonemptyString(event.errorKind);
  const base = {
    runId,
    seq: typeof event.seq === "number" ? event.seq : undefined,
    message,
    scope,
  };
  const action: SessionProjectionEvent =
    event.state === "delta"
      ? { type: "runDelta", ...base, eventSeq }
      : {
          type: "runTerminal",
          ...base,
          status:
            event.state === "aborted"
              ? "aborted"
              : event.state === "error"
                ? errorKind === "timeout"
                  ? "timeout"
                  : "error"
                : event.yielded === true && stopReason === "end_turn"
                  ? "yielded"
                  : stopReason === "error"
                    ? "error"
                    : "completed",
          suppressErrorNotice: event.suppressErrorNotice === true ? true : undefined,
          stopReason: stopReason ?? undefined,
          errorKind: errorKind ?? undefined,
          errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
        };
  const next = reduceSessionProjection(projection, action);
  return { projection: next, previousRun: projection.runs[runId], currentRun: next.runs[runId] };
}
