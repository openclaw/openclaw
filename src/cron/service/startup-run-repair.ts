import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { resolveCronCompletionStatus } from "../completion-status.js";
import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { parseAbsoluteTimeMs } from "../parse.js";
import type { CronRunLogEntry } from "../run-log-types.js";
import type { InterruptedStartupRun } from "../store/run-recovery.types.js";
import type {
  CronFailureNotificationDelivery,
  CronJob,
  CronResolvedDeliveryState,
  CronRunStatus,
  CronTriggerEvalOutcome,
} from "../types.js";
import { isRecurringTimeSchedule } from "./jobs-scheduling.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "./state.js";
import {
  applyJobResult,
  applyScriptRunResult,
  applyTriggerNoFireResult,
} from "./timer-outcomes.js";
import { canReceiveDeferredSessionEvents } from "./timer-session-route.js";
import { applyTriggerRunResult } from "./timer-trigger.js";

function resolveOneShotReplacementAtMs(job: CronJob, runningAtMs: number): number | undefined {
  if (job.schedule.kind !== "at" || !job.enabled) {
    return undefined;
  }
  const nextRunAtMs = job.state.nextRunAtMs;
  if (typeof nextRunAtMs !== "number" || nextRunAtMs <= runningAtMs) {
    return undefined;
  }
  return parseAbsoluteTimeMs(job.schedule.at) === nextRunAtMs ? nextRunAtMs : undefined;
}

export function markInterruptedStartupRun(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  runningAtMs: number;
  primaryDelivery?: Pick<CronResolvedDeliveryState, "delivered" | "status" | "error">;
  preservedOccurrenceAtMs?: number;
  restartRetryAtMs?: number;
  nowMs: number;
}): InterruptedStartupRun {
  const { job, runningAtMs, nowMs } = params;
  const editedSlotAtMs =
    job.enabled && isRecurringTimeSchedule(job.schedule) && job.state.runningScheduleChangeId
      ? asDateTimestampMs(job.state.nextRunAtMs)
      : undefined;
  const preservedAtMs =
    editedSlotAtMs ??
    (job.enabled ? params.preservedOccurrenceAtMs : undefined) ??
    resolveOneShotReplacementAtMs(job, runningAtMs);
  const replacementAtMs = preservedAtMs ?? params.restartRetryAtMs;
  params.state.deps.log.warn(
    { jobId: job.id, runningAtMs },
    "cron: marking interrupted running job failed on startup",
  );

  job.state.runningAtMs = undefined;
  job.state.runningReceiptId = undefined;
  if (editedSlotAtMs === undefined) {
    delete job.state.runningScheduleChangeId;
  }
  job.state.lastRunAtMs = runningAtMs;
  job.state.lastRunStatus = "error";
  job.state.lastStatus = "error";
  job.state.lastError = STARTUP_INTERRUPTED_ERROR;
  job.state.lastDiagnostics = undefined;
  job.state.lastDiagnosticSummary = undefined;
  delete job.state.unreadNoticeThroughMs;
  if (job.schedule.kind === "at" && canReceiveDeferredSessionEvents(job)) {
    job.state.exposedNoticeThroughMs = runningAtMs;
  }
  job.state.lastErrorReason = undefined;
  job.state.lastDurationMs = Math.max(0, nowMs - runningAtMs);
  job.state.lastDelivered = params.primaryDelivery?.delivered ?? false;
  job.state.lastDeliveryStatus = params.primaryDelivery?.status ?? "unknown";
  job.state.lastDeliveryError = params.primaryDelivery
    ? params.primaryDelivery.error
    : STARTUP_INTERRUPTED_ERROR;
  job.state.deliverySuppressionReason = undefined;
  job.state.lastFailureNotificationDelivered = undefined;
  job.state.lastFailureNotificationDeliveryStatus = "not-requested";
  job.state.lastFailureNotificationDeliveryError = undefined;
  job.state.nextRunAtMs = replacementAtMs;
  if (preservedAtMs === undefined) {
    job.state.startupCatchupAtMs = params.restartRetryAtMs;
    if (params.restartRetryAtMs !== undefined) {
      job.state.restartRetryConsumed = true;
    } else {
      delete job.state.restartRetryConsumed;
    }
  }
  job.updatedAtMs = nowMs;

  if (job.schedule.kind === "at" && replacementAtMs === undefined) {
    if (job.enabled) {
      job.state.oneShotEnded = true;
    }
    job.enabled = false;
  }

  return {
    jobId: job.id,
    ...(replacementAtMs === undefined ? {} : { replacementAtMs }),
    runAtMs: runningAtMs,
    durationMs: job.state.lastDurationMs,
  };
}

export function restoreFinalizedStartupRun(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  runningAtMs: number;
  primaryDelivery?: CronFailureNotificationDelivery;
  preservedOccurrenceAtMs?: number;
  entry: CronRunLogEntry & { status: CronRunStatus };
  scriptResult?: { scriptStateChanged: true; scriptState?: unknown };
  triggerEval?: CronTriggerEvalOutcome;
  triggerStateRetired?: boolean;
  deferredNotifications: DeferredCronNotifications;
}): { shouldDelete: boolean; replacementAtMs?: number } | undefined {
  const { state, job, runningAtMs, entry } = params;
  const triggerOwnership = params.triggerStateRetired ? "stale" : "current";
  const startedAt = asDateTimestampMs(entry.runAtMs ?? runningAtMs);
  const endedAt = asDateTimestampMs(entry.ts);
  if (startedAt === undefined || startedAt < 0 || endedAt === undefined || endedAt < 0) {
    state.deps.log.warn(
      { jobId: job.id },
      "cron: ignoring finalized startup run with an invalid timestamp envelope",
    );
    return undefined;
  }
  const replacementAtMs =
    (entry.nextRunAtMs === params.preservedOccurrenceAtMs
      ? params.preservedOccurrenceAtMs
      : undefined) ?? resolveOneShotReplacementAtMs(job, startedAt);
  const persistedNextRunAtMs = asDateTimestampMs(job.state.nextRunAtMs);
  const scheduleOwnership =
    typeof job.state.runningScheduleChangeId === "string" ||
    (job.schedule.kind === "at" &&
      (!job.enabled ||
        replacementAtMs !== undefined ||
        (persistedNextRunAtMs !== undefined && persistedNextRunAtMs > startedAt)))
      ? "stale"
      : "current";
  const retiredTriggerStoppedSchedule =
    params.triggerStateRetired &&
    params.triggerEval?.fired === true &&
    entry.status === "ok" &&
    entry.nextRunAtMs === undefined;
  job.state.startupCatchupAtMs = undefined;
  if (params.triggerEval?.fired === false && entry.status !== "error") {
    applyTriggerNoFireResult(
      state,
      job,
      { startedAt, endedAt, triggerEval: params.triggerEval },
      {
        scheduleMode: scheduleOwnership === "stale" ? "stale-preserve" : "advance",
        triggerOwnership,
        replay: true,
        deferredNotifications: params.deferredNotifications,
      },
    );
    return {
      shouldDelete: false,
      ...(replacementAtMs === undefined ? {} : { replacementAtMs }),
    };
  }
  const completionStatus =
    entry.completionStatus ??
    resolveCronCompletionStatus({
      status: entry.status,
      delivered: entry.delivered,
      deliveryStatus: entry.deliveryStatus,
    });
  const shouldDelete = applyJobResult(
    state,
    job,
    {
      ...entry,
      errorReason: entry.errorReason,
      completionStatus,
      deliveryState: {
        delivered: entry.delivered,
        status: entry.deliveryStatus ?? "unknown",
        error: entry.deliveryError,
        deliverySuppressionReason: entry.deliverySuppressionReason,
        failureNotification: entry.failureNotificationDelivery ?? { status: "not-requested" },
      },
      startedAt,
      endedAt,
    },
    {
      replay: true,
      primaryDelivery: params.primaryDelivery,
      scheduleOwnership,
      ...(scheduleOwnership === "current" && !retiredTriggerStoppedSchedule
        ? { replaySchedule: { nextRunAtMs: entry.nextRunAtMs } }
        : {}),
      deferredNotifications: params.deferredNotifications,
    },
  );

  job.state.lastDurationMs = entry.durationMs ?? Math.max(0, endedAt - startedAt);
  job.state.lastErrorReason = entry.errorReason;
  if (entry.failureNotificationDelivery) {
    job.state.lastFailureNotificationDelivered = entry.failureNotificationDelivery.delivered;
    job.state.lastFailureNotificationDeliveryStatus = entry.failureNotificationDelivery.status;
    job.state.lastFailureNotificationDeliveryError = entry.failureNotificationDelivery.error;
    const lastAlert = job.state.lastFailureAlertAtMs;
    if (
      entry.failureNotificationDelivery.status !== "not-requested" &&
      completionStatus !== "succeeded" &&
      (lastAlert === undefined || lastAlert < endedAt || lastAlert > state.deps.nowMs())
    ) {
      job.state.lastFailureAlertAtMs = endedAt;
      if (entry.status === "skipped") {
        job.state.failureAlertIncident = { scope: "run" };
      }
    }
  }
  if (params.triggerEval) {
    applyTriggerRunResult(
      job,
      { completionStatus, endedAt, triggerEval: params.triggerEval },
      { ownsOnceDisarm: scheduleOwnership === "current", triggerOwnership },
    );
  }
  if (params.scriptResult) {
    applyScriptRunResult(job, { completionStatus, ...params.scriptResult }, { triggerOwnership });
  }
  state.deps.log.info(
    { jobId: job.id, runningAtMs, status: entry.status },
    "cron: restored finalized run history on startup",
  );
  return {
    shouldDelete,
    ...(replacementAtMs === undefined ? {} : { replacementAtMs }),
  };
}
