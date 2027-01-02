import { parseAbsoluteTimeMs } from "../parse.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import type { CronJob } from "../types.js";
import {
  computeJobPreviousRunAtOrBeforeMs,
  DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
  hasActiveCronRun,
  hasScheduledNextRunAtMs,
  isJobEnabled,
  isTimeScheduledJob,
  resolveCronRefireStartMs,
  resolveJobErrorBackoffUntilMs,
  resolveJobLastRunEndedAtMs,
  resolveJobLastRunStatus,
} from "./jobs-scheduling.js";
import {
  pendingOneShotFollowUpAtMs,
  resolveForcePreservedOneShotAtMs,
} from "./one-shot-schedule.js";
import { hasPendingCronTriggerInterval } from "./trigger-interval.js";

export function hasMissedCronSlotSinceLastRun(job: CronJob, nowMs: number): boolean {
  const lastTriggerEvalAtMs = job.trigger ? job.state.lastTriggerEvalAtMs : undefined;
  const lastRunStatus = resolveJobLastRunStatus(job);
  const coveredThroughMs =
    lastRunStatus === "ok" || lastRunStatus === "skipped"
      ? resolveJobLastRunEndedAtMs(job)
      : job.state.lastRunAtMs;
  const lastRunAtMs =
    lastTriggerEvalAtMs === undefined
      ? coveredThroughMs
      : Math.max(coveredThroughMs ?? lastTriggerEvalAtMs, lastTriggerEvalAtMs);
  const nextRunAtMs = job.state.nextRunAtMs;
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
      (job.state.pacedNextRunAtMs === nextRunAtMs ||
        job.state.forcePreservedNextRunAtMs === nextRunAtMs ||
        resolveCronRefireStartMs(job, nextRunAtMs) !== undefined ||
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
  if (
    hasScheduledNextRunAtMs(next) &&
    nowMs < next &&
    (!params.allowCronMissedRunByLastRun || job.state.startupCatchupAtMs === next)
  ) {
    return false;
  }
  const lastRunStatus = resolveJobLastRunStatus(job);
  if (params.skipAtIfAlreadyRan && job.schedule.kind === "at" && lastRunStatus) {
    if (
      hasScheduledNextRunAtMs(next) &&
      (job.state.startupCatchupAtMs === next || resolveForcePreservedOneShotAtMs(job) === next)
    ) {
      return nowMs >= next;
    }
    const lastRun = job.state.lastRunAtMs;
    const nextRun = job.state.nextRunAtMs;
    if (
      typeof lastRun === "number" &&
      typeof nextRun === "number" &&
      nextRun > lastRun &&
      parseAbsoluteTimeMs(job.schedule.at) === nextRun
    ) {
      return nowMs >= nextRun;
    }
    const followUp = pendingOneShotFollowUpAtMs(job, lastRunStatus);
    return followUp !== undefined && nowMs >= followUp;
  }
  if (isErrorBackoffPending(job, nowMs, lastRunStatus)) {
    return false;
  }
  if (hasScheduledNextRunAtMs(next) && nowMs >= next) {
    const lastRunAtMs = job.state.lastRunAtMs;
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
