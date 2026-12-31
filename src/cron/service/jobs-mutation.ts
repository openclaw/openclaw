import { isDeepStrictEqual } from "node:util";
import { keepsLearning } from "../../agents/knowledge-scribe-scope.js";
import { isCronJobActive } from "../active-jobs.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual, sameLearningTarget } from "../schedule-identity.js";
import { reconcileCronSourceIdentity } from "../source-schedule.js";
import {
  parseCronStreamSandboxTarget,
  type CronStreamSandboxTarget,
} from "../stream-sandbox-target.js";
import type { CronJobPatch, CronStoredJob } from "../types.js";
import {
  computeJobNextRunAtMs,
  hasScheduledNextRunAtMs,
  isJobEnabled,
  resolveFirstTriggerCheckAtMs,
  resolveJobLastRunStatus,
} from "./jobs-scheduling.js";
import {
  pendingOneShotFollowUpAtMs,
  resolveForcePreservedOneShotAtMs,
} from "./one-shot-schedule.js";

export function cloneCronJobForMutation(job: CronStoredJob): CronStoredJob {
  const { runtimeAuthority, ...mutableJob } = job;
  return { ...structuredClone(mutableJob), ...(runtimeAuthority ? { runtimeAuthority } : {}) };
}

export function applyCronStreamSandboxTarget(
  job: CronStoredJob,
  target?: CronStreamSandboxTarget,
): void {
  if (job.schedule.kind !== "stream") {
    if (target !== undefined) {
      throw new TypeError("Sandbox stream targets require a stream schedule");
    }
    delete job.streamSandbox;
    return;
  }
  if (target !== undefined) {
    const parsed = parseCronStreamSandboxTarget(target);
    if (!parsed) {
      throw new TypeError("Invalid sandbox stream target");
    }
    job.streamSandbox = parsed;
  }
}

export function movesOneShot(previous: CronStoredJob, next: CronStoredJob): boolean {
  return next.schedule.kind === "at" && !isDeepStrictEqual(previous.schedule, next.schedule);
}

export function finalizeUpdatedJob(params: {
  job: CronStoredJob;
  nextJob: CronStoredJob;
  now: number;
  schedulingInputsRequested: boolean;
  disableRequested?: boolean;
  scheduleChanged: boolean;
  explicitTriggerState?: CronJobPatch["state"];
  streamRestartExhaustedRequested?: boolean;
  isJobActive?: (id: string) => boolean;
  userTimezone?: string;
}) {
  const { job, nextJob, now } = params;
  if (params.scheduleChanged && nextJob.schedule.kind === "every") {
    const anchor = nextJob.schedule.anchorMs;
    if (typeof anchor !== "number" || !Number.isFinite(anchor)) {
      const previousAnchorMs =
        job.schedule.kind === "every" &&
        job.schedule.everyMs === nextJob.schedule.everyMs &&
        typeof job.schedule.anchorMs === "number" &&
        Number.isFinite(job.schedule.anchorMs)
          ? job.schedule.anchorMs
          : undefined;
      const fallbackAnchorMs = previousAnchorMs ?? now;
      nextJob.schedule = {
        ...nextJob.schedule,
        anchorMs: Math.max(0, Math.floor(fallbackAnchorMs)),
      };
    }
  }
  reconcileCronSourceIdentity(job, nextJob, params.streamRestartExhaustedRequested);

  const previousScript = job.payload.kind === "script" ? job.payload.script : undefined;
  const nextScript = nextJob.payload.kind === "script" ? nextJob.payload.script : undefined;
  const executableScriptChanged =
    job.trigger?.script !== nextJob.trigger?.script || previousScript !== nextScript;
  if (executableScriptChanged) {
    for (const field of [
      "triggerState",
      "triggerEvalCount",
      "lastTriggerEvalAtMs",
      "lastTriggerFireAtMs",
    ] as const) {
      if (params.explicitTriggerState && Object.hasOwn(params.explicitTriggerState, field)) {
        Object.assign(nextJob.state, { [field]: params.explicitTriggerState[field] });
      } else {
        delete nextJob.state[field];
      }
    }
  }

  const schedulingInputsChanged =
    params.schedulingInputsRequested && !cronSchedulingInputsEqual(job, nextJob);

  const retryEdited =
    job.state.restartRetryConsumed &&
    resolveCronJobConfigRevision(job) !==
      resolveCronJobConfigRevision({
        ...nextJob,
        enabled: job.enabled,
        name: job.name,
        displayName: job.displayName,
        description: job.description,
        lifetime: job.lifetime,
        ...(nextJob.lifetime !== job.lifetime && job.deleteAfterRun && !nextJob.deleteAfterRun
          ? { deleteAfterRun: job.deleteAfterRun }
          : {}),
        ...(resolveForcePreservedOneShotAtMs(job) !== undefined
          ? { activeHours: job.activeHours, idleOnly: job.idleOnly }
          : {}),
      });
  if (retryEdited && !schedulingInputsChanged && job.state.runningAtMs === undefined) {
    delete nextJob.state.restartRetryConsumed;
    delete nextJob.state.startupCatchupAtMs;
    delete nextJob.state.admissionDeferred;
    if (nextJob.schedule.kind === "at") {
      nextJob.state.oneShotEnded = true;
      nextJob.enabled = false;
    }
    nextJob.state.nextRunAtMs = computeJobNextRunAtMs(nextJob, now, { preserveEveryAnchor: true });
  } else if (retryEdited) {
    nextJob.state.restartRetryConsumed = true;
  }

  const deferred = nextJob.state.admissionDeferred;
  if (
    deferred &&
    ((nextJob.schedule.kind === "at" &&
      (!isDeepStrictEqual(job.activeHours, nextJob.activeHours) ||
        job.enabled !== nextJob.enabled)) ||
      (job.idleOnly && !nextJob.idleOnly))
  ) {
    deferred.retryAtMs = now;
  }

  if (params.scheduleChanged && nextJob.schedule.kind === "cron" && !isJobEnabled(nextJob)) {
    computeJobNextRunAtMs({ ...nextJob, enabled: true }, now);
  }

  nextJob.updatedAtMs = now;
  const stoppingRun =
    !isJobEnabled(nextJob) &&
    (isJobEnabled(job) || params.disableRequested) &&
    job.state.runningAtMs !== undefined;
  const enablementOnly =
    !schedulingInputsChanged ||
    cronSchedulingInputsEqual({ ...job, enabled: nextJob.enabled }, nextJob);
  if (
    stoppingRun &&
    enablementOnly &&
    job.schedule.kind === "at" &&
    (job.state.runningScheduleChangeId === undefined ||
      job.state.runningScheduleChangeId === job.state.runningReceiptId) &&
    job.state.forcePreservedNextRunAtMs === undefined
  ) {
    nextJob.state.oneShotEnded = true;
  }
  const retiredLearningTarget = keepsLearning(job) && !sameLearningTarget(job, nextJob);
  if (retiredLearningTarget && !schedulingInputsChanged) {
    if (job.state.consecutiveErrors || job.state.runningAtMs !== undefined) {
      nextJob.state.pacedNextRunAtMs = undefined;
      if (isJobEnabled(nextJob)) {
        nextJob.state.nextRunAtMs = computeJobNextRunAtMs(nextJob, now);
      }
    }
    nextJob.state.consecutiveErrors = 0;
  }
  if (schedulingInputsChanged) {
    if (!enablementOnly || nextJob.schedule.kind !== "at") {
      delete nextJob.state.admissionDeferred;
    }
    nextJob.state.scheduleActivatedAtMs = now;
    nextJob.state.startupCatchupAtMs = undefined;
    nextJob.state.pacedNextRunAtMs = undefined;
    if (
      job.state.pacedNextRunAtMs !== undefined &&
      job.state.pacedNextRunAtMs > now &&
      isJobEnabled(nextJob) &&
      sameLearningTarget(job, nextJob)
    ) {
      nextJob.state.pacedNextRunAtMs = job.state.pacedNextRunAtMs;
    }
    if (movesOneShot(job, nextJob) || retiredLearningTarget) {
      nextJob.state.consecutiveErrors = 0;
    }
    nextJob.state.forcePreservedNextRunAtMs = enablementOnly
      ? resolveForcePreservedOneShotAtMs(job)
      : undefined;
    if (isJobEnabled(nextJob)) {
      const retained = nextJob.state.forcePreservedNextRunAtMs;
      if (job.state.oneShotEnded && retained !== undefined) {
        nextJob.state.forcePreservedNextRunAtMs = Math.max(now, retained);
      }
      nextJob.state.nextRunAtMs =
        nextJob.state.pacedNextRunAtMs ??
        nextJob.state.forcePreservedNextRunAtMs ??
        computeJobNextRunAtMs(nextJob, now);
    } else {
      if (
        enablementOnly &&
        job.state.runningAtMs === undefined &&
        job.state.queuedAtMs === undefined
      ) {
        nextJob.state.forcePreservedNextRunAtMs ??= pendingOneShotFollowUpAtMs(
          job,
          resolveJobLastRunStatus(job),
        );
      }
      nextJob.state.nextRunAtMs = undefined;
      nextJob.state.queuedAtMs = undefined;
      if (!(params.isJobActive ?? isCronJobActive)(nextJob.id)) {
        Object.assign(nextJob.state, { runningAtMs: undefined, runningReceiptId: undefined });
        delete nextJob.state.runningScheduleChangeId;
      }
    }
    if (nextJob.state.forcePreservedNextRunAtMs === undefined) {
      delete nextJob.state.restartRetryConsumed;
    }
    if (
      !isDeepStrictEqual(job.schedule, nextJob.schedule) ||
      nextJob.state.nextRunAtMs !== undefined ||
      (isJobEnabled(nextJob) && nextJob.schedule.kind === "on-exit")
    ) {
      delete nextJob.state.oneShotEnded;
    }
  } else if (isJobEnabled(nextJob) && !hasScheduledNextRunAtMs(nextJob.state.nextRunAtMs)) {
    nextJob.state.nextRunAtMs = computeJobNextRunAtMs(nextJob, now);
  }
  const firstCheckAtMs = isDeepStrictEqual(job.trigger, nextJob.trigger)
    ? undefined
    : resolveFirstTriggerCheckAtMs(nextJob, now, params.userTimezone);
  if (firstCheckAtMs !== undefined) {
    delete nextJob.state.admissionDeferred;
    nextJob.state.scheduleActivatedAtMs = firstCheckAtMs;
    nextJob.state.nextRunAtMs = firstCheckAtMs;
  } else if (
    executableScriptChanged &&
    !schedulingInputsChanged &&
    nextJob.schedule.kind === "cron" &&
    nextJob.trigger &&
    (typeof nextJob.state.lastTriggerEvalAtMs !== "number" ||
      !Number.isFinite(nextJob.state.lastTriggerEvalAtMs))
  ) {
    const fenceCandidates = [now];
    if (
      typeof nextJob.state.scheduleActivatedAtMs === "number" &&
      Number.isFinite(nextJob.state.scheduleActivatedAtMs)
    ) {
      fenceCandidates.push(nextJob.state.scheduleActivatedAtMs);
    }
    if (
      typeof job.state.lastTriggerEvalAtMs === "number" &&
      Number.isFinite(job.state.lastTriggerEvalAtMs)
    ) {
      fenceCandidates.push(job.state.lastTriggerEvalAtMs);
    }
    nextJob.state.scheduleActivatedAtMs = Math.max(...fenceCandidates);
  }
  if (nextJob.state.runningAtMs !== job.state.runningAtMs) {
    delete nextJob.state.runningReceiptId;
  }
}
