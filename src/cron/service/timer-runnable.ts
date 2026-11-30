import { parseAbsoluteTimeMs } from "../parse.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import type { CronJob, CronRunStatus } from "../types.js";
import {
  computeJobPreviousRunAtOrBeforeMs,
  DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
  hasActiveCronRun,
  hasScheduledNextRunAtMs,
  isJobEnabled,
  isTimeScheduledJob,
  resolveJobErrorBackoffUntilMs,
  resolveJobLastRunEndedAtMs,
  resolveJobLastRunStatus,
} from "./jobs-scheduling.js";
import {
  isCronOneShotContinuationJob,
  resolveForcePreservedOneShotAtMs,
} from "./one-shot-schedule.js";
import { hasPendingCronTriggerInterval } from "./trigger-interval.js";

/**
 * Reports whether a cron job's last completed occurrence is older than its previous
 * effective slot, which is how restart catch-up detects a missed run once
 * nextRunAtMs has already advanced past it.
 */
export function hasMissedCronSlotSinceLastRun(job: CronJob, nowMs: number): boolean {
  const lastTriggerEvalAtMs = job.trigger ? job.state.lastTriggerEvalAtMs : undefined;
  const lastRunStatus = resolveJobLastRunStatus(job);
  // Successful and skipped runs already advance from their end. Slots covered
  // by that execution must not become new misses when the scheduler restarts.
  const coveredThroughMs =
    lastRunStatus === "ok" || lastRunStatus === "skipped"
      ? resolveJobLastRunEndedAtMs(job)
      : job.state.lastRunAtMs;
  const lastRunAtMs =
    lastTriggerEvalAtMs === undefined
      ? coveredThroughMs
      : Math.max(coveredThroughMs ?? lastTriggerEvalAtMs, lastTriggerEvalAtMs);
  const nextRunAtMs = job.state.nextRunAtMs;
  // A rate-limited scheduled run can skip natural slots until its provider resets.
  // A later schedule edit owns its own slots.
  const rateLimitedSchedule =
    lastRunStatus === "error" &&
    job.state.lastErrorReason === "rate_limit" &&
    (job.state.lastRunAtMs ?? 0) >= (job.state.scheduleActivatedAtMs ?? 0);
  if (
    typeof lastRunAtMs !== "number" ||
    !Number.isFinite(lastRunAtMs) ||
    hasPendingCronTriggerInterval(job, nowMs) ||
    (hasScheduledNextRunAtMs(nextRunAtMs) &&
      nowMs < nextRunAtMs &&
      // A manual run retains the exact pending occurrence, including a provider retry.
      (job.state.pacedNextRunAtMs === nextRunAtMs ||
        job.state.forcePreservedNextRunAtMs === nextRunAtMs ||
        rateLimitedSchedule))
  ) {
    return false;
  }
  let previousRunAtMs: number | undefined;
  try {
    previousRunAtMs = computeJobPreviousRunAtOrBeforeMs(job, nowMs);
  } catch {
    return false;
  }
  if (previousRunAtMs === undefined || previousRunAtMs <= lastRunAtMs) {
    return false;
  }
  // Slots computed from freshly edited scheduling inputs never existed before
  // those inputs took effect, so they are not missed runs. lastRunAtMs belongs
  // to the retired schedule and would otherwise stay stale forever (#91944).
  const activatedAtMs = job.state.scheduleActivatedAtMs;
  if (typeof activatedAtMs !== "number" || !Number.isFinite(activatedAtMs)) {
    return true;
  }
  return previousRunAtMs > activatedAtMs;
}

export function isRunnableJob(params: {
  job: CronJob;
  nowMs: number;
  forced?: boolean;
  skipAtIfAlreadyRan?: boolean;
  allowCronMissedRunByLastRun?: boolean;
  activeInProcess?: boolean;
}): boolean {
  const { job, nowMs } = params;
  if (!job.state) {
    job.state = {};
  }
  if (
    !hasCanonicalCronDeliveryMode(job.delivery) ||
    hasActiveCronRun(job, params.activeInProcess)
  ) {
    return false;
  }
  if (params.forced) {
    return true;
  }
  if (
    !isJobEnabled(job) ||
    !isTimeScheduledJob(job) ||
    nowMs < (job.state.admissionDeferred?.retryAtMs ?? 0)
  ) {
    return false;
  }
  const next = job.state.nextRunAtMs;
  // A recorded startup deferral also owns the missed-slot path across restarts.
  // Keep their dominant no-due path ahead of run-history normalization.
  if (
    hasScheduledNextRunAtMs(next) &&
    nowMs < next &&
    (!params.allowCronMissedRunByLastRun || job.state.startupCatchupAtMs === next)
  ) {
    return false;
  }
  const lastRunStatus = resolveJobLastRunStatus(job);
  if (params.skipAtIfAlreadyRan && job.schedule.kind === "at" && lastRunStatus) {
    // The recovery owner recorded pending work after checking the exact task
    // identity. Its scheduled slot remains due even when the old run started later.
    if (
      hasScheduledNextRunAtMs(next) &&
      (job.state.startupCatchupAtMs === next || resolveForcePreservedOneShotAtMs(job) === next)
    ) {
      return nowMs >= next;
    }
    const lastRun = job.state.lastRunAtMs;
    const nextRun = job.state.nextRunAtMs;
    // Terminal history belongs to the old occurrence. A matching newer
    // one-shot still owns its scheduled catch-up after a restart.
    if (
      typeof lastRun === "number" &&
      typeof nextRun === "number" &&
      nextRun > lastRun &&
      (parseAbsoluteTimeMs(job.schedule.at) === nextRun ||
        (isCronOneShotContinuationJob(job) && job.state.pacedNextRunAtMs === nextRun))
    ) {
      return nowMs >= nextRun;
    }
    // Other terminal one-shots stay consumed unless their owner explicitly
    // scheduled a failed retry (#24355).
    if (isScheduledTerminalOneShotRetry(job, lastRunStatus, lastRun, nextRun)) {
      return typeof nextRun === "number" && nowMs >= nextRun;
    }
    return false;
  }
  if (isErrorBackoffPending(job, nowMs, lastRunStatus)) {
    // Error retry windows are anchored at run end; persisted start-based
    // retry timestamps from older state must not bypass active backoff.
    return false;
  }
  if (hasScheduledNextRunAtMs(next) && nowMs >= next) {
    const lastRunAtMs = job.state.lastRunAtMs;
    // Startup loads persisted state before maintenance recompute. Suppress a
    // completed stale slot, but still replay a newer slot due by restart time.
    // A force run explicitly leaves its scheduled occurrence unconsumed.
    const alreadyCompletedDueCronSlot =
      params.allowCronMissedRunByLastRun &&
      job.schedule.kind === "cron" &&
      job.state.forcePreservedNextRunAtMs !== next &&
      (lastRunStatus === "ok" || lastRunStatus === "skipped") &&
      typeof lastRunAtMs === "number" &&
      Number.isFinite(lastRunAtMs) &&
      lastRunAtMs >= next;
    if (!alreadyCompletedDueCronSlot) {
      return true;
    }
    let latestRunAtMs: number | undefined;
    try {
      latestRunAtMs = computeJobPreviousRunAtOrBeforeMs(job, nowMs);
    } catch {
      return false;
    }
    const lastEndedAtMs = resolveJobLastRunEndedAtMs(job) ?? lastRunAtMs;
    return latestRunAtMs !== undefined && latestRunAtMs > lastEndedAtMs;
  }
  if (!params.allowCronMissedRunByLastRun || job.schedule.kind !== "cron") {
    return false;
  }
  return hasMissedCronSlotSinceLastRun(job, nowMs);
}

function isScheduledTerminalOneShotRetry(
  job: CronJob,
  lastRunStatus: CronRunStatus,
  lastRun: unknown,
  nextRun: unknown,
): boolean {
  if (
    !isJobEnabled(job) ||
    typeof nextRun !== "number" ||
    typeof lastRun !== "number" ||
    nextRun <= lastRun
  ) {
    return false;
  }
  return lastRunStatus === "error";
}

function isErrorBackoffPending(
  job: CronJob,
  nowMs: number,
  lastRunStatus: ReturnType<typeof resolveJobLastRunStatus>,
): boolean {
  if (job.schedule.kind === "at" || lastRunStatus !== "error") {
    return false;
  }
  const backoffUntilMs = resolveJobErrorBackoffUntilMs(job, DEFAULT_ERROR_BACKOFF_SCHEDULE_MS);
  return backoffUntilMs !== undefined && nowMs < backoffUntilMs;
}
