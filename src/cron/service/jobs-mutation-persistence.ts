import { isDeepStrictEqual } from "node:util";
import { prepareKeyedStoreOptions } from "../../plugin-state/plugin-state-store.validation.js";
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
import { CRON_DEFERRED_NOTICE_OWNER, cronDeferredNoticeKey } from "../store/paths.js";
import {
  resolveCronAuthenticatedCallerOrigin,
  resolveCronAuthenticatedChannelRequester,
} from "../tools-allow-provenance.js";
import type { CronJob, CronStoredJob } from "../types.js";
import {
  findJobOrThrow,
  isJobEnabled,
  isRecurringTimeSchedule,
  isTimeScheduledJob,
} from "./jobs-scheduling.js";
import {
  cronJobMessageActionAuthorityInputsEqual,
  resolveCronJobRunRevision,
} from "./jobs-tool-policy.js";
import {
  discardCommittedJobNotices,
  emit,
  type CronServiceState,
  type CronAddOptions,
} from "./state.js";
import { persistCronJobMutation, type captureCronJobMutationSource } from "./store.js";
import { canReceiveDeferredSessionEvents } from "./timer-session-route.js";
import { resolveDeferredReceiverRunAt } from "./wake.js";

function hasRepeatingChecks(job: CronStoredJob) {
  return isJobEnabled(job) && isRecurringTimeSchedule(job.schedule) && job.trigger?.once !== true;
}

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
  const wasEnabled = isJobEnabled(previousJob);
  const disabling =
    (params.jobMutation.kind === "update" && params.jobMutation.patch.enabled === false) ||
    (wasEnabled && !isJobEnabled(nextJob));
  const resumesRepeating = !hasRepeatingChecks(previousJob) && hasRepeatingChecks(nextJob);
  const touchesReceiver =
    canReceiveDeferredSessionEvents(previousJob) || canReceiveDeferredSessionEvents(nextJob);
  const discardAll =
    disabling ||
    ownerChanged ||
    (!wasEnabled && isJobEnabled(nextJob) && (!touchesReceiver || !resumesRepeating));
  const noticeContextChanged =
    scheduleChanged ||
    previousJob.agentId !== nextJob.agentId ||
    previousJob.sessionTarget !== nextJob.sessionTarget ||
    previousJob.state.lastRunAtMs !== nextJob.state.lastRunAtMs ||
    previousJob.state.lastError !== nextJob.state.lastError;
  const pending =
    !discardAll && (!wasEnabled || resumesRepeating) && touchesReceiver && noticeContextChanged
      ? await state.deps.planDeferredSessionEventEdit?.(previousJob)
      : undefined;
  const recover = resumesRepeating ? pending?.overflow : undefined;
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
      deferredNotices:
        discardAll || pending?.discardOnEdit.length || recover?.size
          ? {
              ...prepareKeyedStoreOptions(CRON_DEFERRED_NOTICE_OWNER, {
                namespace: cronDeferredNoticeKey(state.deps.storeKey, nextJob.id),
                retention: "retained",
              }),
              discard: discardAll ? "all" : (pending?.discardOnEdit ?? []),
              recover,
            }
          : undefined,
      triggerStateChanged,
      scheduleChanged: scheduleChanged || ownerChanged,
    },
    afterCommit: () => {
      if (messageSourceAuthorityChanged) {
        noteActiveCronJobMessageSourceAuthorityMutation(nextJob.id);
      }
      if (scheduleChanged || ownerChanged) {
        const patch = params.jobMutation.kind === "update" ? params.jobMutation.patch : undefined;
        const committedJob = findJobOrThrow(state, nextJob.id);
        const oldSource = previousJob.operatorSource?.source;
        const newSource = committedJob.operatorSource?.source;
        const intervalOnly =
          !ownerChanged &&
          previousJob.trigger?.once &&
          previousJob.schedule.kind === "every" &&
          patch?.schedule?.kind === "every" &&
          patch.schedule.everyMs !== previousJob.schedule.everyMs &&
          patch.schedule.anchorMs === undefined &&
          patch.state === undefined &&
          previousJob.state.runningScheduleChangeId === undefined &&
          (!oldSource ||
            isDeepStrictEqual(
              oldSource,
              newSource?.kind === "gateway"
                ? { ...newSource, sourceRunId: oldSource.sourceRunId }
                : newSource,
            )) &&
          resolveCronJobRunRevision({ ...committedJob, schedule: previousJob.schedule }) ===
            resolveCronJobRunRevision(previousJob);
        noteActiveCronJobScheduleMutation(
          nextJob.id,
          intervalOnly ? committedJob.state.runningScheduleChangeId : undefined,
        );
      }
      try {
        if (ownerChanged) {
          requestActiveCronJobCancellation(nextJob.id, "Cron job ownership transferred.");
        } else if (disabling) {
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
  if (discardAll || (!wasEnabled && pending)) {
    await discardCommittedJobNotices(state, committedJob.id, "live");
  } else if (
    touchesReceiver &&
    wasEnabled &&
    isTimeScheduledJob(previousJob) &&
    isTimeScheduledJob(committedJob) &&
    (!isDeepStrictEqual(previousJob.schedule, committedJob.schedule) ||
      !isDeepStrictEqual(previousJob.pacing, committedJob.pacing)) &&
    toMs !== undefined
  ) {
    const fromMs =
      resolveDeferredReceiverRunAt(
        previousJob,
        params.jobMutationSnapshot.nowMs,
        params.jobMutationSnapshot.scheduler?.config.userTimezone,
      ) ?? previousJob.state.nextRunAtMs;
    if (fromMs !== undefined && fromMs !== toMs) {
      await state.deps.rescheduleDeferredSessionEvents?.(committedJob.id, fromMs, toMs);
    }
  }
  return committedJob;
}
