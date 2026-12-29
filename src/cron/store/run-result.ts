import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { oneTimeRenewalStep } from "../failure-notification-text.js";
import { cronRunLogEntryFromEvent } from "../run-event-codec.js";
import {
  cronQuietTriggerDetail,
  cronRunLogEntryToDetail,
  cronRunStorageStatus,
} from "../run-history-detail.js";
import { createCronExecutionId } from "../run-id.js";
import { failureNotificationDeliveryFromJobState } from "../service/failure-alerts.js";
import type { CronEvent, CronJob } from "../types.js";
import type { CronRunHistoryWrite } from "./run-history.types.js";
import type { CronRunFinalizationOutcome } from "./runtime-worker.types.js";

export function cronRunResultEvent(
  job: CronJob,
  result: Omit<CronRunFinalizationOutcome, "errorReason">,
): CronEvent & { action: "finished" } {
  const quiet = result.status === "ok" && result.triggerEval?.fired === false;
  const detail = result.failureNotificationDetail;
  let summary = result.summary;
  if (
    detail?.kind === "missing-creator-channel" &&
    job.schedule.kind === "at" &&
    job.state.oneShotEnded
  ) {
    summary = [summary, oneTimeRenewalStep(detail.requiresGatewayAuthorization)]
      .filter(Boolean)
      .join("\n");
  }
  return {
    jobId: job.id,
    action: "finished",
    job,
    status: quiet ? "skipped" : result.status,
    completionStatus: quiet ? "failed" : result.completionStatus,
    error: quiet ? "queued manual run skipped: trigger condition not met" : result.error,
    summary: quiet
      ? undefined
      : result.job.state.restartResume
        ? ["Resumed after restart.", summary].filter(Boolean).join("\n")
        : summary,
    result: quiet ? undefined : result.result,
    diagnostics: result.diagnostics,
    ...(result.status === "error" && result.agentTerminal
      ? { agentTerminal: result.agentTerminal }
      : {}),
    delivered: result.deliveryState.delivered,
    deliveryStatus: result.deliveryState.status,
    deliveryError: result.deliveryState.error,
    deliverySuppressionReason: result.deliveryState.deliverySuppressionReason,
    failureNotificationDelivery:
      job.state.lastFailureNotificationId !== result.job.state.lastFailureNotificationId
        ? failureNotificationDeliveryFromJobState(job)
        : undefined,
    delivery: result.delivery,
    sessionId: result.sessionId,
    sessionKey: result.sessionKey,
    runId: result.request?.runId ?? result.taskRunId,
    runAtMs: result.startedAt,
    durationMs: Math.max(0, result.endedAt - result.startedAt),
    nextRunAtMs: job.state.nextRunAtMs,
    ...(result.triggerEval ? { triggerFired: result.triggerEval.fired } : {}),
    model: result.model,
    provider: result.provider,
    usage: result.usage,
  };
}

export function cronRunResultHistory(
  storeKey: string,
  job: CronJob,
  result: CronRunFinalizationOutcome,
  defaultAgentId?: string,
): CronRunHistoryWrite {
  const quiet = result.status === "ok" && result.triggerEval?.fired === false;
  const event = cronRunResultEvent(job, result);
  if (result.conflictNotice) {
    const recorded = event.status === "ok" ? event.result?.summary : undefined;
    event.summary = [
      event.summary,
      recorded && !event.summary?.includes(recorded) ? recorded : undefined,
      result.conflictNotice,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const entry = cronRunLogEntryFromEvent(event, result.endedAt, result.errorReason);
  return {
    storeKey,
    jobId: result.jobId,
    runId:
      result.taskRunId ??
      `${createCronExecutionId(result.jobId, result.startedAt)}:${result.runReceipt?.receiptId ?? result.request?.runId ?? "terminal"}`,
    agentId:
      result.runReceipt?.agentId ?? tryResolveCronJobEffectiveAgentId(result.job, defaultAgentId),
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    sessionKey: result.sessionKey,
    status: quiet && !result.request?.runId ? "succeeded" : cronRunStorageStatus(entry),
    error: quiet && !result.request?.runId ? undefined : entry.error,
    summary: entry.summary,
    detail:
      quiet && !result.request?.runId && result.triggerEval
        ? cronQuietTriggerDetail(storeKey, { ...result.triggerEval, fired: false })
        : cronRunLogEntryToDetail(entry, {
            storeKey,
            scriptResult: result,
            triggerEval: result.triggerEval,
          }),
  };
}
