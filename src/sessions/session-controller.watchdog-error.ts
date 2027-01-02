import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { formatDurationHuman } from "../infra/format-time/format-duration.js";
import type { ReplyBackendTurnAssessment } from "./session-controller.turn-status.types.js";
import type { DiagnosticToolAwaiting } from "./session-controller.watchdog.types.js";

export class SessionWatchdogError extends Error {
  override name = "AbortError";
  readonly code = "OPENCLAW_SESSION_WATCHDOG";
  readonly abortCause = "watchdog";
  declare readonly assessment?: ReplyBackendTurnAssessment & { durationMs: number };

  constructor(
    message: string,
    readonly staleReason: "no_activity" | "rate_limited",
    readonly pendingTools: {
      toolName: string;
      toolCallId: string;
      elapsedMs: number;
      explicitDeadline: boolean;
      awaiting?: readonly DiagnosticToolAwaiting[];
    }[],
    assessment?: ReplyBackendTurnAssessment & { durationMs: number },
    readonly stalled = false,
  ) {
    super(message);
    if (assessment) {
      this.assessment = assessment;
    }
  }
}

export function describeWatchdogStop(
  pendingTools: SessionWatchdogError["pendingTools"],
  assessment: SessionWatchdogError["assessment"],
  rateLimitMessage: string | undefined,
  executionDeadline: boolean,
): SessionWatchdogError {
  const exec = pendingTools.find((tool) => tool.awaiting?.some((wait) => wait.kind === "exec"));
  const sessionId = exec?.awaiting?.find((wait) => wait.kind === "exec")?.sessionId;
  const failure =
    assessment?.state === "closed"
      ? "Reply backend closed before completing"
      : exec && executionDeadline
        ? "Reply ran out of time"
        : "Reply operation stalled";
  const detail = exec ? ", with exec pending for " + formatDurationHuman(exec.elapsedMs) : "";
  const handle = sessionId ? " (process session " + sessionId + ")" : "";
  return new SessionWatchdogError(
    rateLimitMessage ?? failure + detail + handle,
    rateLimitMessage === undefined ? "no_activity" : "rate_limited",
    pendingTools,
    assessment,
    rateLimitMessage === undefined && assessment?.state !== "closed" && !executionDeadline,
  );
}

export const SESSION_STALL_ERROR = "the agent made no progress, so OpenClaw stopped it";

export const STALLED_TURN_SUMMARY = "This turn was interrupted because it stopped making progress.";
export const STALLED_TURN_NOTICE_TEXT = `⚠️ ${STALLED_TURN_SUMMARY} Please try again.`;

export const readSessionStallFields = (reason: unknown) =>
  reason instanceof SessionWatchdogError && reason.stalled
    ? { error: SESSION_STALL_ERROR, errorNotice: STALLED_TURN_NOTICE_TEXT }
    : {};

export function readSessionWatchdogFailure(error: unknown) {
  for (const candidate of collectNestedErrorCandidates(error)) {
    if (candidate instanceof SessionWatchdogError) {
      return { staleReason: candidate.staleReason, pendingTools: candidate.pendingTools };
    }
  }
  return undefined;
}

export function readSessionWatchdogStopMessage(error: unknown): string | undefined {
  for (const candidate of collectNestedErrorCandidates(error)) {
    if (
      candidate instanceof SessionWatchdogError &&
      candidate.staleReason === "no_activity" &&
      candidate.pendingTools.some((tool) => tool.awaiting?.some((wait) => wait.kind === "exec"))
    ) {
      return candidate.message;
    }
    if (candidate instanceof SessionWatchdogError && candidate.stalled) {
      return SESSION_STALL_ERROR;
    }
  }
  return undefined;
}
