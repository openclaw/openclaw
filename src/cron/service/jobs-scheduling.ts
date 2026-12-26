import crypto from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { resolveCronTriggerMinIntervalMs } from "../../config/cron-limits.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { firstCronActiveTimeInRange, OUTSIDE_CRON_ACTIVE_HOURS } from "../active-hours.js";
import { isCronJobActive } from "../active-jobs.js";
import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import { resolveCronExecutionRetryHint } from "../retry-hint.js";
import { coerceFiniteScheduleNumber } from "../schedule-number.js";
import {
  computeNextRunAtMs,
  computePreviousRunAtMs,
  matchesOnlyLegacyCronExpression,
} from "../schedule.js";
import {
  cronSourceIdentity,
  createCronSourceIdentity,
  setCronSourceIdentity,
} from "../source-schedule.js";
import { resolveCronStaggerMs } from "../stagger.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import type { CronScheduleMaintenanceOptions } from "../store/runtime-worker.types.js";
import { resolveCronStreamBatching } from "../stream-schedule.js";
import type { CronJob, CronSchedule, CronStoredJob } from "../types.js";
import { autoDisableCronJob } from "./auto-disable.js";
import {
  computeOneShotNextRunAtMs,
  clearInvalidForcePreservedNextRun,
  resolveForcePreservedOneShotAtMs,
} from "./one-shot-schedule.js";
import type { CronJobPolicyContext, CronServiceState, DeferredCronNotifications } from "./state.js";
import { cronTimerWakeAtMs, MIN_REFIRE_GAP_MS } from "./timer-constants.js";
import { hasPendingCronTriggerInterval } from "./trigger-interval.js";

export function resolveCronRestartRetryAtMs(
  job: CronStoredJob,
  startedAtMs: number,
  nowMs: number,
): number | undefined {
  if (
    !isJobEnabled(job) ||
    job.state.restartRetryConsumed ||
    job.payload.kind !== "agentTurn" ||
    !isTimeScheduledJob(job) ||
    (isPluginCommandCronJob(job) && !(job.pluginCommand && job.state.pluginCommandBinding))
  ) {
    return undefined;
  }
  const delay =
    job.schedule.kind === "at"
      ? MIN_REFIRE_GAP_MS
      : errorBackoffMs(normalizeConsecutiveErrors(job.state.consecutiveErrors));
  return Math.max(nowMs, startedAtMs) + delay;
}

const STAGGER_OFFSET_CACHE_MAX = 4096;
const staggerOffsetCache = new Map<string, number>();
const TIME_SCHEDULE_STATE_FIELDS = [
  "startupCatchupAtMs",
  "pacedNextRunAtMs",
  "forcePreservedNextRunAtMs",
  "nextRunAtMs",
] as const;

export type CronScheduleOwnership = {
  reservations: ReadonlyMap<string, { markerAtMs: number; preserveWhenDisabled: boolean }>;
  isJobActive: (jobId: string) => boolean;
};

function ownsCronRunMarker(
  ownership: CronScheduleOwnership,
  jobId: string,
  markerAtMs: number,
  requireForce = false,
): boolean {
  const reservation = ownership.reservations.get(jobId);
  return (
    reservation?.markerAtMs === markerAtMs && (!requireForce || reservation.preserveWhenDisabled)
  );
}

export function normalizeStreamScheduleBounds(schedule: CronSchedule): CronSchedule {
  if (schedule.kind !== "stream") {
    return schedule;
  }
  const resolved = resolveCronStreamBatching(schedule);
  return {
    ...schedule,
    ...(schedule.batchMs !== undefined ? { batchMs: resolved.batchMs } : {}),
    ...(schedule.maxBatchBytes !== undefined ? { maxBatchBytes: resolved.maxBatchBytes } : {}),
  };
}

export const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
export const DEFAULT_ERROR_BACKOFF_SCHEDULE_MS = [
  30_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
];

function isFiniteTimestamp(value: unknown): value is number {
  return asDateTimestampMs(value) !== undefined;
}

export function hasScheduledNextRunAtMs(value: unknown): value is number {
  return isFiniteTimestamp(value) && value > 0;
}

export function resolveNextRunAtMsOrDisable(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  candidate: unknown;
  deferredNotifications: DeferredCronNotifications;
}): number | undefined {
  const nextRunAtMs = asDateTimestampMs(params.candidate);
  if (nextRunAtMs !== undefined && nextRunAtMs > 0) {
    return nextRunAtMs;
  }
  autoDisableCronJob({
    job: params.job,
    atMs: params.state.deps.nowMs(),
    consecutiveErrors: 1,
    deferredNotifications: params.deferredNotifications,
  });
  return undefined;
}

export function resolveJobLastRunStatus(job: Pick<CronJob, "state">) {
  return job.state.lastRunStatus ?? job.state.lastStatus;
}

export function isRecurringTimeSchedule(schedule: CronSchedule): boolean {
  return schedule.kind === "every" || schedule.kind === "cron";
}

function lastRunAtMsForSchedule(job: CronJob): number | undefined {
  const { lastRunAtMs, nextRunAtMs, scheduleActivatedAtMs } = job.state;
  if (
    job.trigger &&
    job.schedule.kind === "every" &&
    nextRunAtMs !== undefined &&
    nextRunAtMs === scheduleActivatedAtMs &&
    lastRunAtMs !== undefined &&
    lastRunAtMs <= nextRunAtMs
  ) {
    return undefined;
  }
  return isRecurringTimeSchedule(job.schedule) &&
    job.state.runningAtMs === undefined &&
    job.state.runningScheduleChangeId
    ? undefined
    : lastRunAtMs;
}

export function resolveJobLastRunEndedAtMs(job: CronJob): number | undefined {
  const lastRunAtMs = lastRunAtMsForSchedule(job);
  if (!isFiniteTimestamp(lastRunAtMs)) {
    return undefined;
  }
  const lastDurationMs =
    typeof job.state.lastDurationMs === "number" && Number.isFinite(job.state.lastDurationMs)
      ? Math.max(0, Math.floor(job.state.lastDurationMs))
      : 0;
  return lastRunAtMs + lastDurationMs;
}

export function errorBackoffMs(
  consecutiveErrors: number,
  scheduleMs = DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
): number {
  const idx = Math.min(consecutiveErrors - 1, scheduleMs.length - 1);
  return expectDefined(scheduleMs[Math.max(0, idx)], "schedule ms entry at math.max(0, idx)");
}

export function normalizeConsecutiveErrors(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function shouldPreserveEveryAnchor(job: CronJob): boolean {
  return (
    normalizeConsecutiveErrors(job.state.consecutiveErrors) > 0 ||
    job.state.lastError === STARTUP_INTERRUPTED_ERROR
  );
}

export function resolveJobErrorBackoffUntilMs(
  job: CronJob,
  scheduleMs = DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
): number | undefined {
  if (
    resolveJobLastRunStatus(job) !== "error" ||
    (isRecurringTimeSchedule(job.schedule) &&
      (job.state.lastRunAtMs ?? 0) < (job.state.scheduleActivatedAtMs ?? 0))
  ) {
    return undefined;
  }
  const lastEndedAtMs = resolveJobLastRunEndedAtMs(job);
  if (lastEndedAtMs === undefined) {
    return undefined;
  }
  const consecutiveErrors = normalizeConsecutiveErrors(job.state.consecutiveErrors);
  return asDateTimestampMs(lastEndedAtMs + errorBackoffMs(consecutiveErrors, scheduleMs));
}

export function resolveStableCronOffsetMs(jobId: string, staggerMs: number) {
  if (staggerMs <= 1) {
    return 0;
  }
  const cacheKey = `${staggerMs}:${jobId}`;
  const cached = staggerOffsetCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const digest = crypto.createHash("sha256").update(jobId).digest();
  const offset = digest.readUInt32BE(0) % staggerMs;
  pruneMapToMaxSize(staggerOffsetCache, STAGGER_OFFSET_CACHE_MAX - 1);
  staggerOffsetCache.set(cacheKey, offset);
  return offset;
}

function computeStaggeredCronNextRunAtMs(job: CronJob, nowMs: number) {
  if (job.schedule.kind !== "cron") {
    return computeNextRunAtMs(job.schedule, nowMs);
  }

  const staggerMs = resolveCronStaggerMs(job.schedule);
  const offsetMs = resolveStableCronOffsetMs(job.id, staggerMs);
  if (offsetMs <= 0) {
    return computeNextRunAtMs(job.schedule, nowMs);
  }

  let cursorMs = Math.max(0, nowMs - offsetMs);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const baseNext = computeNextRunAtMs(job.schedule, cursorMs);
    if (baseNext === undefined) {
      return undefined;
    }
    const shifted = baseNext + offsetMs;
    if (isFiniteTimestamp(shifted) && shifted > nowMs) {
      return shifted;
    }
    cursorMs = Math.max(cursorMs + 1, baseNext + 1_000);
  }
  return undefined;
}

function computeStaggeredCronPreviousRunAtMs(job: CronJob, nowMs: number) {
  if (job.schedule.kind !== "cron") {
    return undefined;
  }

  const staggerMs = resolveCronStaggerMs(job.schedule);
  const offsetMs = resolveStableCronOffsetMs(job.id, staggerMs);
  if (offsetMs <= 0) {
    return computePreviousRunAtMs(job.schedule, nowMs);
  }

  let cursorMs = Math.max(0, nowMs - offsetMs);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const basePrevious = computePreviousRunAtMs(job.schedule, cursorMs);
    if (basePrevious === undefined) {
      return undefined;
    }
    const shifted = basePrevious + offsetMs;
    if (isFiniteTimestamp(shifted) && shifted <= nowMs) {
      return shifted;
    }
    cursorMs = Math.max(0, basePrevious - 1_000);
  }
  return undefined;
}

function computeStaggeredCronPreviousRunAtOrBeforeMs(job: CronJob, nowMs: number) {
  const previous = computeStaggeredCronPreviousRunAtMs(job, nowMs);
  const probeMs = nowMs + 1_000;
  if (!isFiniteTimestamp(probeMs)) {
    return previous;
  }

  const boundary = computeStaggeredCronPreviousRunAtMs(job, probeMs);
  if (
    isFiniteTimestamp(boundary) &&
    boundary <= nowMs &&
    (!isFiniteTimestamp(previous) || boundary > previous)
  ) {
    return boundary;
  }
  return previous;
}

function isStaggeredCronRunAtMs(job: CronJob, runAtMs: number): boolean {
  if (job.schedule.kind !== "cron" || !isFiniteTimestamp(runAtMs)) {
    return false;
  }
  const previous = computeStaggeredCronPreviousRunAtOrBeforeMs(job, runAtMs);
  return previous === runAtMs;
}

function mayBePendingCronRetry(job: CronJob, slot: number, backoffUntilMs: number): boolean {
  const { state } = job;
  if (
    slot < backoffUntilMs ||
    normalizeConsecutiveErrors(state.consecutiveErrors) > DEFAULT_MAX_TRANSIENT_RETRIES
  ) {
    return false;
  }
  const hint = resolveCronExecutionRetryHint({
    error: state.lastError,
    classifiedReason: state.lastErrorReason,
  });
  return (
    hint.category === "rate_limit" ||
    (slot === backoffUntilMs && (!state.lastErrorReason || hint.retryable))
  );
}

export function resolveCronRefireStartMs(job: CronJob, slot: number): number | undefined {
  if (job.schedule.kind !== "cron") {
    return undefined;
  }
  const activatedAt = job.state.scheduleActivatedAtMs ?? 0;
  if (job.trigger) {
    const evaluatedAt = job.state.lastTriggerEvalAtMs;
    return evaluatedAt === job.updatedAtMs &&
      evaluatedAt >= activatedAt &&
      slot === evaluatedAt + resolveCronTriggerMinIntervalMs()
      ? evaluatedAt
      : undefined;
  }
  const status = resolveJobLastRunStatus(job);
  if ((status !== "ok" && status !== "skipped") || (job.state.lastRunAtMs ?? 0) < activatedAt) {
    return undefined;
  }
  const endedAt = resolveJobLastRunEndedAtMs(job);
  return endedAt !== undefined && slot === endedAt + MIN_REFIRE_GAP_MS ? endedAt : undefined;
}

export function isLegacyCronSlot(job: CronJob): boolean {
  const { schedule, state } = job;
  const slot = state.nextRunAtMs;
  if (
    schedule.kind !== "cron" ||
    typeof schedule.expr !== "string" ||
    !schedule.expr.includes("?") ||
    !isJobEnabled(job) ||
    !hasScheduledNextRunAtMs(slot) ||
    state.restartRetryConsumed ||
    state.admissionDeferred ||
    state.startupCatchupAtMs === slot ||
    state.pacedNextRunAtMs === slot ||
    state.forcePreservedNextRunAtMs === slot
  ) {
    return false;
  }
  const refireStart = resolveCronRefireStartMs(job, slot);
  if (refireStart === undefined && hasPendingCronTriggerInterval(job, slot - 1)) {
    return false;
  }
  const newerEvaluation =
    job.trigger &&
    state.lastTriggerEvalAtMs !== undefined &&
    state.lastTriggerEvalAtMs > (resolveJobLastRunEndedAtMs(job) ?? 0);
  const backoff = newerEvaluation ? undefined : resolveJobErrorBackoffUntilMs(job);
  if (backoff !== undefined && mayBePendingCronRetry(job, slot, backoff)) {
    return false;
  }
  const offset = resolveStableCronOffsetMs(job.id, resolveCronStaggerMs(schedule));
  const endedAt = slot === backoff ? resolveJobLastRunEndedAtMs(job) : refireStart;
  try {
    return matchesOnlyLegacyCronExpression(
      schedule,
      slot - offset,
      endedAt === undefined ? undefined : endedAt - offset,
    );
  } catch {
    return false;
  }
}

function isStaleFutureCronSlot(job: CronJob, nowMs: number): boolean {
  const nextRun = job.state.nextRunAtMs;
  if (
    job.schedule.kind !== "cron" ||
    job.state.restartRetryConsumed ||
    !hasScheduledNextRunAtMs(nextRun) ||
    nowMs >= nextRun ||
    typeof job.state.queuedAtMs === "number" ||
    typeof job.state.runningAtMs === "number"
  ) {
    return false;
  }

  const backoffUntilMs = resolveJobErrorBackoffUntilMs(job, DEFAULT_ERROR_BACKOFF_SCHEDULE_MS);
  if (
    (backoffUntilMs !== undefined && nowMs < backoffUntilMs && nextRun <= backoffUntilMs) ||
    hasPendingCronTriggerInterval(job, nowMs) ||
    resolveCronRefireStartMs(job, nextRun) !== undefined
  ) {
    return false;
  }
  let naturalNext: number | undefined;
  try {
    naturalNext = computeStaggeredCronNextRunAtMs(job, nowMs);
  } catch {
    return false;
  }
  if (!isFiniteTimestamp(naturalNext) || nextRun === naturalNext) {
    return false;
  }
  let isScheduledSlot;
  try {
    isScheduledSlot = isStaggeredCronRunAtMs(job, nextRun);
  } catch {
    return false;
  }
  if (isScheduledSlot) {
    return false;
  }
  if (nextRun < naturalNext) {
    return job.payload.kind !== "agentTurn";
  }
  let followingNaturalNext: number | undefined;
  try {
    followingNaturalNext = computeStaggeredCronNextRunAtMs(job, naturalNext);
  } catch {
    return false;
  }
  if (!isFiniteTimestamp(followingNaturalNext)) {
    return false;
  }
  const naturalIntervalMs = followingNaturalNext - naturalNext;
  return naturalIntervalMs > 0 && nextRun >= followingNaturalNext + naturalIntervalMs;
}

export function resolveEveryAnchorMs(params: {
  schedule: { everyMs: number; anchorMs?: number };
  fallbackAnchorMs: number;
}) {
  const coerced = coerceFiniteScheduleNumber(params.schedule.anchorMs);
  if (coerced !== undefined) {
    return Math.max(0, Math.floor(coerced));
  }
  if (isFiniteTimestamp(params.fallbackAnchorMs)) {
    return Math.max(0, Math.floor(params.fallbackAnchorMs));
  }
  return 0;
}

function hasInvalidExplicitEveryAnchor(schedule: { anchorMs?: number }): boolean {
  if (schedule.anchorMs === undefined) {
    return false;
  }
  const coerced = coerceFiniteScheduleNumber(schedule.anchorMs);
  return coerced === undefined || coerced < 0;
}

export function findJobOrThrow(state: CronServiceState, id: string) {
  const job = state.store?.jobs.find((j) => j.id === id);
  if (!job) {
    throw new Error(`unknown cron job id: ${id}`);
  }
  return job;
}

export function isJobEnabled(job: Pick<CronJob, "enabled">): boolean {
  return job.enabled ?? true;
}

export function isTimeScheduledJob(job: Pick<CronJob, "schedule">): boolean {
  return (
    job.schedule.kind !== "on-exit" &&
    job.schedule.kind !== "stream" &&
    job.schedule.kind !== "event"
  );
}

export function resolveFirstTriggerCheckAtMs(
  job: CronJob,
  nowMs: number,
  userTimezone?: string,
): number | undefined {
  return job.trigger &&
    job.schedule.kind === "every" &&
    isJobEnabled(job) &&
    firstCronActiveTimeInRange(job.activeHours, nowMs, nowMs, userTimezone) !== undefined
    ? nowMs
    : undefined;
}

export function computeJobNextRunAtMs(
  job: CronJob,
  nowMs: number,
  opts?: { preserveEveryAnchor?: boolean; afterRunning?: boolean },
): number | undefined {
  if (!isJobEnabled(job)) {
    return undefined;
  }
  if (job.schedule.kind === "every") {
    if (hasInvalidExplicitEveryAnchor(job.schedule)) {
      return undefined;
    }
    const everyMsRaw = coerceFiniteScheduleNumber(job.schedule.everyMs);
    if (everyMsRaw === undefined) {
      return undefined;
    }
    const everyMs = Math.floor(everyMsRaw);
    if (everyMs < 1) {
      return undefined;
    }
    const fallbackAnchorMs = isFiniteTimestamp(job.createdAtMs) ? job.createdAtMs : nowMs;
    const anchorMs = resolveEveryAnchorMs({
      schedule: job.schedule,
      fallbackAnchorMs,
    });
    const lastRunAtMs = opts?.preserveEveryAnchor
      ? undefined
      : opts?.afterRunning && job.state.runningAtMs !== undefined
        ? job.state.runningAtMs
        : lastRunAtMsForSchedule(job);
    if (isFiniteTimestamp(lastRunAtMs) && lastRunAtMs >= anchorMs) {
      const nextFromLastRun = Math.floor(lastRunAtMs) + everyMs;
      if (!isFiniteTimestamp(nextFromLastRun)) {
        return undefined;
      }
      if (nextFromLastRun > nowMs) {
        return nextFromLastRun;
      }
    }
    const next = computeNextRunAtMs({ ...job.schedule, everyMs, anchorMs }, nowMs);
    return isFiniteTimestamp(next) ? next : undefined;
  }
  if (job.schedule.kind === "at") {
    return computeOneShotNextRunAtMs(job, resolveJobLastRunStatus(job));
  }
  const next = computeStaggeredCronNextRunAtMs(job, nowMs);
  if (next === undefined && job.schedule.kind === "cron") {
    const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
    return computeStaggeredCronNextRunAtMs(job, nextSecondMs);
  }
  return isFiniteTimestamp(next) ? next : undefined;
}

export function computeJobPreviousRunAtOrBeforeMs(job: CronJob, nowMs: number): number | undefined {
  if (!isJobEnabled(job) || job.schedule.kind !== "cron") {
    return undefined;
  }
  return asDateTimestampMs(computeStaggeredCronPreviousRunAtOrBeforeMs(job, nowMs));
}

const MAX_SCHEDULE_ERRORS = 3;

export function recordScheduleComputeError(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  err: unknown;
  deferredNotifications: DeferredCronNotifications;
}): boolean {
  const { state, job, err } = params;
  const errorCount = (job.state.scheduleErrorCount ?? 0) + 1;
  const errText = formatErrorMessageWithCode(err);

  job.state.scheduleErrorCount = errorCount;
  job.state.nextRunAtMs = undefined;
  job.state.lastError = `schedule error: ${errText}`;

  if (errorCount >= MAX_SCHEDULE_ERRORS) {
    autoDisableCronJob({
      job,
      atMs: state.deps.nowMs(),
      consecutiveErrors: errorCount,
      deferredNotifications: params.deferredNotifications,
    });
    state.deps.log.error(
      { jobId: job.id, name: job.name, errorCount, err: errText },
      "cron: auto-disabled job after repeated schedule errors",
    );
  } else {
    state.deps.log.warn(
      { jobId: job.id, name: job.name, errorCount, err: errText },
      "cron: failed to compute next run for job (skipping)",
    );
  }

  return true;
}

function normalizeJobTickState(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  ownership: CronScheduleOwnership;
}): {
  changed: boolean;
  skip: boolean;
} {
  const { job, ownership } = params;
  let changed = false;

  if (!job.state) {
    job.state = {};
    changed = true;
  }

  if (
    (job.schedule.kind === "stream" || job.schedule.kind === "event") &&
    !cronSourceIdentity(job)?.trim()
  ) {
    setCronSourceIdentity(job, createCronSourceIdentity());
    changed = true;
  }

  if (
    (!isJobEnabled(job) && job.state.forcePreservedNextRunAtMs !== job.state.nextRunAtMs) ||
    !isTimeScheduledJob(job)
  ) {
    for (const key of TIME_SCHEDULE_STATE_FIELDS) {
      if (
        key === "forcePreservedNextRunAtMs" &&
        resolveForcePreservedOneShotAtMs(job) !== undefined
      ) {
        continue;
      }
      if (job.state[key] !== undefined) {
        job.state[key] = undefined;
        changed = true;
      }
    }
  }
  if (!isJobEnabled(job)) {
    if (
      job.state.runningAtMs !== undefined &&
      !ownsCronRunMarker(ownership, job.id, job.state.runningAtMs, true) &&
      !ownership.isJobActive(job.id)
    ) {
      Object.assign(job.state, { runningAtMs: undefined, runningReceiptId: undefined });
      delete job.state.runningScheduleChangeId;
      changed = true;
    }
    return { changed, skip: true };
  }

  if (!hasScheduledNextRunAtMs(job.state.nextRunAtMs) && job.state.nextRunAtMs !== undefined) {
    job.state.nextRunAtMs = undefined;
    changed = true;
  }

  changed = clearInvalidForcePreservedNextRun(job) || changed;

  return { changed, skip: false };
}

export function recomputeJobNextRunAtMs(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  nowMs: number;
  deferredNotifications: DeferredCronNotifications;
  skipScheduleErrorHandling?: boolean;
}) {
  let changed = false;
  try {
    let newNext = computeJobNextRunAtMs(params.job, params.nowMs);
    if (
      params.job.schedule.kind !== "at" &&
      resolveJobLastRunStatus(params.job) === "error" &&
      isFiniteTimestamp(params.job.state.lastRunAtMs)
    ) {
      const backoffFloor = resolveJobErrorBackoffUntilMs(
        params.job,
        DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
      );
      if (newNext !== undefined) {
        newNext = backoffFloor !== undefined ? Math.max(newNext, backoffFloor) : newNext;
      }
    }
    if (params.job.state.nextRunAtMs !== newNext) {
      if (isRecurringTimeSchedule(params.job.schedule)) {
        delete params.job.state.restartRetryConsumed;
      }
      params.job.state.nextRunAtMs = newNext;
      changed = true;
    }
    if (params.job.state.scheduleErrorCount) {
      params.job.state.scheduleErrorCount = undefined;
      changed = true;
    }
  } catch (err) {
    if (params.skipScheduleErrorHandling) {
      return false;
    }
    if (
      recordScheduleComputeError({
        state: params.state,
        job: params.job,
        err,
        deferredNotifications: params.deferredNotifications,
      })
    ) {
      changed = true;
    }
  }
  return changed;
}

type CronMaintenanceOptions = CronScheduleMaintenanceOptions & {
  deferredNotifications: DeferredCronNotifications;
};

function isExpiredCronScheduleRepairCandidate(
  job: CronJob,
  nowMs: number,
  active: boolean,
): boolean {
  const nextRunAtMs = job.state.nextRunAtMs;
  const lastRunAtMs = lastRunAtMsForSchedule(job);
  const backoffUntilMs = resolveJobErrorBackoffUntilMs(job, DEFAULT_ERROR_BACKOFF_SCHEDULE_MS);
  return (
    hasScheduledNextRunAtMs(nextRunAtMs) &&
    nowMs >= nextRunAtMs &&
    typeof job.state.queuedAtMs !== "number" &&
    typeof job.state.runningAtMs !== "number" &&
    !active &&
    !job.state.restartRetryConsumed &&
    job.state.admissionDeferred === undefined &&
    job.state.startupCatchupAtMs !== nextRunAtMs &&
    job.state.forcePreservedNextRunAtMs !== nextRunAtMs &&
    ((isFiniteTimestamp(lastRunAtMs) && lastRunAtMs >= nextRunAtMs) ||
      (backoffUntilMs !== undefined && nowMs < backoffUntilMs && nextRunAtMs < backoffUntilMs))
  );
}

function deferredUserWindowUpdate(
  job: CronJob,
  now: number,
  options?: CronScheduleMaintenanceOptions,
) {
  if (
    options?.activeHoursUserTimezone === undefined ||
    job.schedule.kind !== "at" ||
    !job.activeHours ||
    (job.activeHours.timezone ?? "user") !== "user"
  ) {
    return undefined;
  }
  const deferred = job.state.admissionDeferred;
  if (!deferred) {
    return undefined;
  }
  const opening =
    deferred.reason === OUTSIDE_CRON_ACTIVE_HOURS && deferred.retryAtMs > now
      ? firstCronActiveTimeInRange(
          job.activeHours,
          now,
          deferred.retryAtMs - 1,
          options.activeHoursUserTimezone ?? undefined,
        )
      : undefined;
  const retryAtMs =
    opening !== undefined && cronTimerWakeAtMs(opening, now) < deferred.retryAtMs
      ? opening
      : deferred.retryAtMs;
  return retryAtMs !== deferred.retryAtMs ? { ...deferred, retryAtMs } : undefined;
}

export function needsCronTimerMaintenance(
  job: CronJob,
  nowMs: number,
  options?: CronScheduleMaintenanceOptions,
): boolean {
  if (hasActiveCronRun(job, false)) {
    return false;
  }
  if (options?.activeHoursUserTimezone !== undefined) {
    return deferredUserWindowUpdate(job, nowMs, options) !== undefined;
  }
  if (!isTimeScheduledJob(job)) {
    return TIME_SCHEDULE_STATE_FIELDS.some((key) => job.state[key] !== undefined);
  }
  if (!isJobEnabled(job)) {
    return (
      job.state.forcePreservedNextRunAtMs !== job.state.nextRunAtMs &&
      TIME_SCHEDULE_STATE_FIELDS.some((key) => job.state[key] !== undefined)
    );
  }
  return (
    (options?.recomputeExpired !== false &&
      isExpiredCronScheduleRepairCandidate(job, nowMs, false)) ||
    (options?.repairFutureCronNextRunAtMs !== false && isStaleFutureCronSlot(job, nowMs)) ||
    (isJobEnabled(job) && !hasScheduledNextRunAtMs(job.state.nextRunAtMs))
  );
}

export function recomputeSingleJobForMaintenance(
  state: CronJobPolicyContext,
  job: CronJob,
  opts: CronMaintenanceOptions,
  ownership: CronScheduleOwnership,
): boolean {
  const now = opts.nowMs ?? state.deps.nowMs();
  if (opts.activeHoursUserTimezone !== undefined) {
    if (hasActiveCronRun(job, ownership.isJobActive(job.id))) {
      return false;
    }
    const deferred = deferredUserWindowUpdate(job, now, opts);
    if (!deferred) {
      return false;
    }
    job.state.admissionDeferred = deferred;
    return true;
  }
  const tick = normalizeJobTickState({ state, job, ownership });
  let changed = tick.changed;
  if (tick.skip) {
    return changed;
  }
  const recomputeExpired = opts.recomputeExpired ?? false;
  const repairFutureCronNextRunAtMs = opts.repairFutureCronNextRunAtMs ?? true;
  const recomputeJob = () =>
    recomputeJobNextRunAtMs({
      state,
      job,
      nowMs: now,
      deferredNotifications: opts.deferredNotifications,
      skipScheduleErrorHandling: opts.skipScheduleErrorHandling,
    });
  const startupCatchupAtMs = job.state.startupCatchupAtMs;
  const pacedNextRunAtMs = job.state.pacedNextRunAtMs;
  const nextRunAtMs = job.state.nextRunAtMs;
  const hasForcePreservedNextRun =
    isFiniteTimestamp(job.state.forcePreservedNextRunAtMs) &&
    hasScheduledNextRunAtMs(nextRunAtMs) &&
    job.state.forcePreservedNextRunAtMs === nextRunAtMs;
  const hasPendingStartupCatchup =
    isFiniteTimestamp(startupCatchupAtMs) &&
    hasScheduledNextRunAtMs(nextRunAtMs) &&
    startupCatchupAtMs === nextRunAtMs;
  if (startupCatchupAtMs !== undefined && !hasPendingStartupCatchup) {
    job.state.startupCatchupAtMs = undefined;
    changed = true;
  }
  const hasPendingPacedNextRun =
    isFiniteTimestamp(pacedNextRunAtMs) &&
    hasScheduledNextRunAtMs(nextRunAtMs) &&
    pacedNextRunAtMs === nextRunAtMs;
  if (pacedNextRunAtMs !== undefined && !hasPendingPacedNextRun) {
    job.state.pacedNextRunAtMs = undefined;
    changed = true;
  }

  if (!hasScheduledNextRunAtMs(job.state.nextRunAtMs)) {
    changed = recomputeJob() || changed;
  } else if (
    repairFutureCronNextRunAtMs &&
    !hasPendingStartupCatchup &&
    !hasPendingPacedNextRun &&
    !hasForcePreservedNextRun &&
    isStaleFutureCronSlot(job, now)
  ) {
    changed = recomputeJob() || changed;
  } else if (
    recomputeExpired &&
    isExpiredCronScheduleRepairCandidate(job, now, ownership.isJobActive(job.id))
  ) {
    changed = recomputeJob() || changed;
  }
  return changed;
}

export function nextWakeAtMs(state: CronServiceState): number | undefined {
  let nextWake: number | undefined;
  for (const job of state.store?.jobs ?? []) {
    if (
      isJobEnabled(job) &&
      hasCanonicalCronDeliveryMode(job.delivery) &&
      isTimeScheduledJob(job) &&
      hasScheduledNextRunAtMs(job.state.nextRunAtMs)
    ) {
      nextWake = Math.min(
        nextWake ?? Infinity,
        Math.max(job.state.nextRunAtMs, job.state.admissionDeferred?.retryAtMs ?? 0),
      );
    }
  }
  return nextWake;
}

export function hasActiveCronRun(job: Pick<CronJob, "id" | "state">, activeInProcess?: boolean) {
  return (
    typeof job.state.queuedAtMs === "number" ||
    typeof job.state.runningAtMs === "number" ||
    (activeInProcess ?? isCronJobActive(job.id))
  );
}
