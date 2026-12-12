/** Completes a canonical job edit before authority rebinding and persistence. */
import { isDeepStrictEqual } from "node:util";
import { firstCronActiveTimeInRange } from "../active-hours.js";
import { isCronJobActive } from "../active-jobs.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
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

export function isCronDisableOnlyPatch(patch: CronJobPatch): boolean {
  return patch.enabled === false && Object.keys(patch).length === 1;
}

export function cronUpdateRetainsExecutionAuthority(
  job: Pick<CronStoredJob, "operatorSource" | "ownerTransferPending">,
  patch: CronJobPatch,
): boolean {
  return (
    isCronDisableOnlyPatch(patch) ||
    (job.operatorSource !== undefined &&
      !job.ownerTransferPending &&
      patch.enabled === true &&
      Object.keys(patch).length === 1)
  );
}

/** Keep the harness-owned immutable envelope intact when copying mutable job fields. */
export function cloneCronJobForMutation(job: CronStoredJob): CronStoredJob {
  const { runtimeAuthority, ...mutableJob } = job;
  // structuredClone changes null-prototype JSON objects, which would make an
  // unchanged declaration look different and discard the envelope's immutability.
  return { ...structuredClone(mutableJob), ...(runtimeAuthority ? { runtimeAuthority } : {}) };
}

/** Only private caller options can install a sandbox target; unrelated edits retain it. */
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
      // Inherit the previous cadence anchor only for an unchanged-interval
      // re-save (UIs resubmit the schedule without the internal anchorMs).
      // Without this an idempotent edit re-phases the job to now, shifting
      // every future fire time and skipping an already-due slot. A genuine
      // interval change still anchors to the edit time so the new cadence
      // starts now, matching the prior update semantics.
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
  // Source identity belongs to the durable job mutation, not the process
  // watcher. Equivalent resaves preserve it; disable/enable and source changes
  // rotate it in the same write that changes the public job definition.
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

  // Only advance a recurring job's next run when the schedule/enabled inputs
  // actually changed. An idempotent re-save (same schedule, or re-enabling an
  // already-enabled job) must preserve a still-due slot, matching the
  // add/remove maintenance recompute; otherwise the pending run is dropped.
  const schedulingInputsChanged =
    params.schedulingInputsRequested && !cronSchedulingInputsEqual(job, nextJob);

  // The occurrence is still due. Recheck admission under the edited policy
  // without resetting the waiting episode or the schedule.
  const deferred = nextJob.state.admissionDeferred;
  if (
    deferred &&
    nextJob.schedule.kind === "at" &&
    (!isDeepStrictEqual(job.activeHours, nextJob.activeHours) ||
      (job.idleOnly && !nextJob.idleOnly))
  ) {
    if (!isDeepStrictEqual(job.activeHours, nextJob.activeHours)) {
      deferred.activeHoursEligibleAtMs =
        firstCronActiveTimeInRange(
          job.activeHours,
          deferred.activeHoursEligibleAtMs ?? job.state.nextRunAtMs ?? now,
          now,
          params.userTimezone,
        ) ?? now;
    }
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
  // Disable ends the active occurrence, not a replacement schedule or a slot borrowed by Run now.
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
  if (schedulingInputsChanged) {
    // Anchor restart catch-up to the new inputs. Without this, startup replays a
    // slot the previous schedule never had, because lastRunAtMs still belongs to
    // the old one and looks perpetually stale against the new slots.
    delete nextJob.state.admissionDeferred;
    nextJob.state.scheduleActivatedAtMs = now;
    nextJob.state.startupCatchupAtMs = undefined;
    // A paced timestamp is owned by the exact schedule, pacing bounds, and
    // trigger mode that produced it. Configuration changes release both the
    // slot and its provenance so natural schedule math can take ownership.
    nextJob.state.pacedNextRunAtMs = undefined;
    // While paused there is no runnable slot. A real schedule edit replaces the
    // retained occurrence; an enablement edit alone cannot consume it.
    nextJob.state.forcePreservedNextRunAtMs = enablementOnly
      ? resolveForcePreservedOneShotAtMs(job)
      : undefined;
    if (isJobEnabled(nextJob)) {
      // An ended occurrence releases a fresh attempt on enable; a paused one keeps its deadline.
      const retained = nextJob.state.forcePreservedNextRunAtMs;
      if (job.state.oneShotEnded && retained !== undefined) {
        nextJob.state.forcePreservedNextRunAtMs = Math.max(now, retained);
      }
      nextJob.state.nextRunAtMs =
        nextJob.state.forcePreservedNextRunAtMs ?? computeJobNextRunAtMs(nextJob, now);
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
      // Preserve only genuine execution. Queued reservations must clear so a
      // disabled job can accept a later force run with the same timestamp.
      if (!(params.isJobActive ?? isCronJobActive)(nextJob.id)) {
        Object.assign(nextJob.state, { runningAtMs: undefined, runningReceiptId: undefined });
        delete nextJob.state.runningScheduleChangeId;
      }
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
  // A changed trigger gets its first evaluation now, like a new one; edits rerun it.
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
