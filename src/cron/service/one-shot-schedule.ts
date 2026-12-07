/** One-shot occurrence ownership across manual runs and scheduling. */
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { parseAbsoluteTimeMs } from "../parse.js";
import { computeNextRunAtMs } from "../schedule.js";
import { resolveCronSessionTargetSessionKey } from "../session-target.js";
import type { CronJob, CronRunStatus } from "../types.js";

/** Chat recovery schedules one continuation, not a continuing automation. */
export function isChatRetryJob(
  job: Pick<CronJob, "declarationKey" | "schedule" | "payload" | "sessionTarget">,
): boolean {
  return (
    job.declarationKey?.startsWith("chat-retry:") === true &&
    job.schedule.kind === "at" &&
    job.payload.kind === "agentTurn" &&
    resolveCronSessionTargetSessionKey(job.sessionTarget) !== undefined
  );
}

/** Only explicit conversation continuations can rearm a one-shot through next_check. */
export function isCronOneShotContinuationJob(
  job: Pick<CronJob, "declarationKey" | "schedule" | "payload" | "sessionTarget">,
): boolean {
  return (
    !isChatRetryJob(job) &&
    job.schedule.kind === "at" &&
    job.payload.kind === "agentTurn" &&
    resolveCronSessionTargetSessionKey(job.sessionTarget) !== undefined
  );
}

/** Both scheduled runtime paths share the same next-check eligibility. */
export function isCronNextCheckEnabled(
  job: Pick<CronJob, "declarationKey" | "schedule" | "payload" | "sessionTarget" | "pacing">,
): boolean {
  return !isChatRetryJob(job) && (job.pacing !== undefined || isCronOneShotContinuationJob(job));
}

/** A finished one-shot can leave a separate retry or an explicit next check pending. */
export function pendingOneShotFollowUpAtMs(job: CronJob, lastRunStatus: CronRunStatus | undefined) {
  if (isChatRetryJob(job)) {
    return undefined;
  }
  const { lastRunAtMs, nextRunAtMs, pacedNextRunAtMs } = job.state;
  return job.schedule.kind === "at" &&
    lastRunAtMs !== undefined &&
    nextRunAtMs !== undefined &&
    nextRunAtMs > lastRunAtMs &&
    (lastRunStatus === "error" ||
      (pacedNextRunAtMs === nextRunAtMs && isCronOneShotContinuationJob(job)))
    ? nextRunAtMs
    : undefined;
}

/** A retained one-shot owns its occurrence until consumption or a schedule edit. */
export function resolveForcePreservedOneShotAtMs(job: CronJob): number | undefined {
  if (job.schedule.kind !== "at") {
    return undefined;
  }
  const preserved = asDateTimestampMs(job.state.forcePreservedNextRunAtMs);
  if (!job.enabled && job.state.nextRunAtMs === undefined) {
    return preserved;
  }
  return preserved === (job.state.nextRunAtMs ?? parseAbsoluteTimeMs(job.schedule.at))
    ? preserved
    : undefined;
}

/** Only future occurrences are borrowed; retry or pacing slots take precedence. */
export function resolveManualOneShotOccurrenceAtMs(job: CronJob, ownershipAtMs: number) {
  const occurrenceAtMs =
    job.schedule.kind === "at"
      ? (job.state.nextRunAtMs ??
        resolveForcePreservedOneShotAtMs(job) ??
        computeNextRunAtMs(job.schedule, ownershipAtMs))
      : undefined;
  return occurrenceAtMs !== undefined && occurrenceAtMs > ownershipAtMs
    ? occurrenceAtMs
    : undefined;
}

/** Reservation owns this provenance before an enablement edit can make completion stale. */
export function retainManualOneShotOccurrence(job: CronJob, ownershipAtMs: number): void {
  job.state.forcePreservedNextRunAtMs = resolveManualOneShotOccurrenceAtMs(job, ownershipAtMs);
}

/** Retained occurrences can restore a missing runnable slot after enablement. */
export function clearInvalidForcePreservedNextRun(job: CronJob): boolean {
  const preserved = job.state.forcePreservedNextRunAtMs;
  const retainsOccurrence =
    job.state.nextRunAtMs === undefined && resolveForcePreservedOneShotAtMs(job) !== undefined;
  if (
    preserved !== undefined &&
    !retainsOccurrence &&
    (asDateTimestampMs(preserved) === undefined || preserved !== job.state.nextRunAtMs)
  ) {
    job.state.forcePreservedNextRunAtMs = undefined;
    return true;
  }
  return false;
}

export function computeOneShotNextRunAtMs(job: CronJob, lastRunStatus: CronRunStatus | undefined) {
  const preserved = resolveForcePreservedOneShotAtMs(job);
  if (preserved !== undefined) {
    return preserved;
  }
  const atMs = job.schedule.kind === "at" ? parseAbsoluteTimeMs(job.schedule.at) : null;
  // A consumed occurrence stays ended unless the schedule was moved past the last run.
  if (
    job.state.oneShotEnded ||
    lastRunStatus === "ok" ||
    (isChatRetryJob(job) && job.state.lastRunAtMs !== undefined)
  ) {
    const startedAt = job.state.oneShotEnded
      ? (job.state.runningAtMs ?? job.state.lastRunAtMs)
      : job.state.lastRunAtMs;
    if (startedAt !== undefined && atMs !== null && atMs <= startedAt) {
      return undefined;
    }
  }
  return atMs ?? undefined;
}
