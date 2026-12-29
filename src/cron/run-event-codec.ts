import { toProtocolFailoverReason, type FailoverReason } from "../agents/failover/signal.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronEvent } from "./types.js";

type CronFinishedEvent = CronEvent & { action: "finished" };

function resolveCronRunEndedAt(event: CronFinishedEvent, fallbackTs: number): number {
  if (
    typeof event.runAtMs === "number" &&
    Number.isFinite(event.runAtMs) &&
    typeof event.durationMs === "number" &&
    Number.isFinite(event.durationMs)
  ) {
    return event.runAtMs + event.durationMs;
  }
  return fallbackTs;
}

export function cronRunLogEntryFromEvent(
  event: CronFinishedEvent,
  fallbackTs: number,
  errorReason: FailoverReason | undefined,
): CronRunLogEntry {
  return {
    ts: resolveCronRunEndedAt(event, fallbackTs),
    jobId: event.jobId,
    action: "finished",
    status: event.status,
    completionStatus: event.completionStatus,
    error: event.error,
    errorReason: errorReason && toProtocolFailoverReason(errorReason),
    summary: event.summary,
    result: event.result,
    diagnostics: event.diagnostics,
    delivered: event.delivered,
    deliveryStatus: event.deliveryStatus,
    deliveryError: event.deliveryError,
    deliverySuppressionReason: event.deliverySuppressionReason,
    failureNotificationDelivery: event.failureNotificationDelivery,
    delivery: event.delivery,
    sessionId: event.sessionId,
    sessionKey: event.sessionKey,
    runId: event.runId,
    runAtMs: event.runAtMs,
    durationMs: event.durationMs,
    nextRunAtMs: event.nextRunAtMs,
    triggerFired: event.triggerFired,
    model: event.model,
    provider: event.provider,
    usage: event.usage,
  };
}
