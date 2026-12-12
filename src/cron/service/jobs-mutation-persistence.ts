import { isDeepStrictEqual } from "node:util";
import {
  noteActiveCronJobMessageSourceAuthorityMutation,
  noteActiveCronJobScheduleMutation,
  noteActiveCronJobTriggerMutation,
  requestActiveCronJobCancellation,
} from "../active-jobs.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import type { CronJobMutation, CronJobMutationSnapshot } from "../store/job-mutations.types.js";
import {
  resolveCronAuthenticatedCallerOrigin,
  resolveCronAuthenticatedChannelRequester,
} from "../tools-allow-provenance.js";
import type { CronJob, CronStoredJob } from "../types.js";
import { findJobOrThrow, isJobEnabled, isTimeScheduledJob } from "./jobs-scheduling.js";
import { cronJobMessageActionAuthorityInputsEqual } from "./jobs-tool-policy.js";
import {
  discardCommittedJobNotices,
  emit,
  type CronServiceState,
  type CronAddOptions,
} from "./state.js";
import { persistCronJobMutation, type captureCronJobMutationSource } from "./store.js";
import {
  findDeferredReceiver,
  resolveDeferredJobTarget,
  resolveDeferredReceiverRunAt,
} from "./wake.js";

export async function persistUpdatedJob(params: {
  state: CronServiceState;
  previousJob: CronStoredJob;
  nextJob: CronStoredJob;
  source: ReturnType<typeof captureCronJobMutationSource>;
  mutationMethod: "cron.add" | "cron.update";
  commitGuard?: () => void;
  streamAuthority?: Pick<
    CronAddOptions,
    "execPolicy" | "sessionEntryCurrent" | "streamExecApproval"
  >;
  agentId?: string;
  preconditionJob?: CronJob;
  jobMutation: CronJobMutation;
  jobMutationSnapshot: CronJobMutationSnapshot;
}) {
  const { state, previousJob, nextJob } = params;
  const defaultAgentId = state.deps.resolveDefaultAgentId
    ? state.deps.resolveDefaultAgentId()
    : state.deps.defaultAgentId;
  resolveCronJobEffectiveAgentId(previousJob, defaultAgentId);
  resolveCronJobEffectiveAgentId(nextJob, defaultAgentId);

  const triggerStateChanged =
    previousJob.trigger?.script !== nextJob.trigger?.script ||
    !isDeepStrictEqual(previousJob.state.triggerState, nextJob.state.triggerState) ||
    ((previousJob.payload.kind === "script" || nextJob.payload.kind === "script") &&
      !isDeepStrictEqual(previousJob.payload, nextJob.payload));
  const ownerChanged = previousJob.ownerProfileId !== nextJob.ownerProfileId;
  // A condition edit can replace the first check without changing the polling interval.
  const scheduleChanged =
    (previousJob.trigger?.once === true) !== (nextJob.trigger?.once === true) ||
    !cronSchedulingInputsEqual(previousJob, nextJob) ||
    previousJob.state.scheduleActivatedAtMs !== nextJob.state.scheduleActivatedAtMs;
  const messageSourceAuthorityChanged =
    !isDeepStrictEqual(previousJob.operatorSource, nextJob.operatorSource) ||
    !cronJobMessageActionAuthorityInputsEqual(previousJob, nextJob) ||
    (triggerStateChanged &&
      Boolean(
        resolveCronAuthenticatedChannelRequester(previousJob) ||
        resolveCronAuthenticatedChannelRequester(nextJob) ||
        resolveCronAuthenticatedCallerOrigin(previousJob) ||
        resolveCronAuthenticatedCallerOrigin(nextJob),
      ));
  if (!isJobEnabled(previousJob) && isJobEnabled(nextJob)) {
    // Clear any notices left by an older Gateway before this job can receive new ones.
    await state.deps.discardDeferredSessionEvents?.(nextJob.id);
  }
  const previousRevision = resolveCronJobConfigRevision(previousJob);
  await persistCronJobMutation({
    state,
    source: params.source,
    method: params.mutationMethod,
    assertCurrent: () => {
      params.commitGuard?.();
      const currentDefaultAgentId = state.deps.resolveDefaultAgentId
        ? state.deps.resolveDefaultAgentId()
        : state.deps.defaultAgentId;
      resolveCronJobEffectiveAgentId(previousJob, currentDefaultAgentId);
      resolveCronJobEffectiveAgentId(nextJob, currentDefaultAgentId);
    },
    streamAuthority: params.streamAuthority,
    agentId: params.agentId,
    preconditionJob: params.preconditionJob,
    expectedJob: { id: previousJob.id, configRevision: previousRevision },
    jobMutation: params.jobMutation,
    jobMutationSnapshot: params.jobMutationSnapshot,
    suppressScheduledJobId: nextJob.id,
    receiptMutation: {
      jobId: nextJob.id,
      triggerStateChanged,
      scheduleChanged: scheduleChanged || ownerChanged,
    },
    afterCommit: () => {
      if (messageSourceAuthorityChanged) {
        noteActiveCronJobMessageSourceAuthorityMutation(nextJob.id);
      }
      if (scheduleChanged || ownerChanged) {
        const patch = params.jobMutation.kind === "update" ? params.jobMutation.patch : undefined;
        const oldSource = previousJob.operatorSource?.source;
        const newSource = nextJob.operatorSource?.source;
        const intervalOnly =
          !ownerChanged &&
          previousJob.trigger?.once &&
          previousJob.schedule.kind === "every" &&
          patch?.schedule?.kind === "every" &&
          patch.schedule.everyMs !== previousJob.schedule.everyMs &&
          patch.schedule.anchorMs === undefined &&
          patch.state === undefined &&
          previousJob.state.runningScheduleChangeId === undefined &&
          // A browser save can attach the first source or reseal the same device for the new schedule.
          // A replacement or removed source still belongs to the newer edit.
          (!oldSource ||
            isDeepStrictEqual(
              oldSource,
              newSource?.kind === "gateway"
                ? { ...newSource, sourceRunId: oldSource.sourceRunId }
                : newSource,
            )) &&
          resolveCronJobConfigRevision({
            ...nextJob,
            schedule: previousJob.schedule,
            displayName: previousJob.displayName,
            operatorSource: previousJob.operatorSource,
          }) === previousRevision;
        noteActiveCronJobScheduleMutation(
          nextJob.id,
          intervalOnly
            ? findJobOrThrow(state, nextJob.id).state.runningScheduleChangeId
            : undefined,
        );
      }
      try {
        if (ownerChanged) {
          requestActiveCronJobCancellation(nextJob.id, "Cron job ownership transferred.");
        } else if (
          params.jobMutation.kind === "update"
            ? params.jobMutation.patch.enabled === false
            : isJobEnabled(previousJob) && !isJobEnabled(nextJob)
        ) {
          requestActiveCronJobCancellation(nextJob.id, "Cron job disabled by operator.");
        }
      } finally {
        if (triggerStateChanged) {
          noteActiveCronJobTriggerMutation(nextJob.id);
        }
      }
    },
    afterPublish: () => {
      const committedJob = findJobOrThrow(state, nextJob.id);
      emit(state, {
        jobId: nextJob.id,
        action: "updated",
        job: committedJob,
        nextRunAtMs: committedJob.state.nextRunAtMs,
      });
    },
  });
  const committedJob = findJobOrThrow(state, nextJob.id);
  const toMs = committedJob.state.nextRunAtMs;
  const { nowMs, scheduler } = params.jobMutationSnapshot;
  const userTimezone = scheduler?.config.userTimezone;
  if (ownerChanged || !isJobEnabled(committedJob)) {
    await discardCommittedJobNotices(state, committedJob.id);
  } else {
    if (!previousJob.trigger && committedJob.trigger && state.deps.reassignDeferredWebhookNotices) {
      const target = resolveDeferredJobTarget(state, previousJob);
      await state.deps.reassignDeferredWebhookNotices(
        previousJob,
        findDeferredReceiver(state, target, nowMs, userTimezone, "wake"),
      );
    }
    if (
      scheduleChanged &&
      isTimeScheduledJob(previousJob) &&
      isTimeScheduledJob(committedJob) &&
      toMs !== undefined
    ) {
      const fromMs =
        resolveDeferredReceiverRunAt(previousJob, nowMs, userTimezone) ??
        previousJob.state.nextRunAtMs;
      if (
        fromMs !== undefined &&
        (fromMs !== toMs || !isDeepStrictEqual(previousJob.schedule, committedJob.schedule))
      ) {
        await state.deps.rescheduleDeferredSessionEvents?.(committedJob.id, fromMs, toMs);
      }
    }
  }
  return committedJob;
}
