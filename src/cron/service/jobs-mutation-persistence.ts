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
import { resolveDeferredReceiverRunAt } from "./wake.js";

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
  jobMutation: Exclude<CronJobMutation, { kind: "remove" }>;
  jobMutationSnapshot: CronJobMutationSnapshot;
}) {
  const { state, previousJob, nextJob, jobMutation } = params;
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
    jobMutation,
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
      const runningOnce =
        previousJob.trigger?.once &&
        previousJob.state.runningAtMs !== undefined &&
        isRecurringTimeSchedule(previousJob.schedule);
      if (scheduleChanged || ownerChanged || runningOnce) {
        const committedJob = findJobOrThrow(state, nextJob.id);
        const edit = jobMutation.kind === "update" ? jobMutation.patch : jobMutation.input;
        const previous = previousJob.schedule;
        const requested = edit.schedule;
        const schedule = committedJob.schedule;
        const cadenceEdit =
          scheduleChanged &&
          edit.state === undefined &&
          previousJob.state.runningScheduleChangeId === undefined &&
          ((previous.kind === "every" &&
            requested?.kind === "every" &&
            requested.everyMs !== previous.everyMs &&
            requested.anchorMs === undefined) ||
            (previous.kind === "cron" &&
              requested?.kind === "cron" &&
              schedule.kind === "cron" &&
              schedule.expr !== previous.expr &&
              schedule.tz === previous.tz &&
              (requested.staggerMs === undefined || schedule.staggerMs === previous.staggerMs)));
        const oldSource = previousJob.operatorSource?.source;
        const newSource = committedJob.operatorSource?.source;
        const sameSource = oldSource
          ? newSource !== undefined &&
            isDeepStrictEqual(oldSource, { ...newSource, sourceRunId: oldSource.sourceRunId })
          : !newSource || cadenceEdit;
        const sameWatcher =
          runningOnce &&
          !ownerChanged &&
          (!scheduleChanged || cadenceEdit) &&
          sameSource &&
          resolveCronJobRunRevision({
            ...committedJob,
            name: previousJob.name,
            schedule: previous,
          }) === resolveCronJobRunRevision(previousJob);
        if (scheduleChanged || !sameWatcher) {
          noteActiveCronJobScheduleMutation(
            nextJob.id,
            sameWatcher ? committedJob.state.runningScheduleChangeId : undefined,
          );
        }
      }
      try {
        if (ownerChanged) {
          requestActiveCronJobCancellation(nextJob.id, "Cron job ownership transferred.");
        } else if (
          jobMutation.kind === "update"
            ? jobMutation.patch.enabled === false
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
  if (ownerChanged || !isJobEnabled(committedJob)) {
    await discardCommittedJobNotices(state, committedJob.id);
  } else if (
    isTimeScheduledJob(previousJob) &&
    isTimeScheduledJob(committedJob) &&
    !isDeepStrictEqual(previousJob.schedule, committedJob.schedule) &&
    toMs !== undefined
  ) {
    const fromMs =
      resolveDeferredReceiverRunAt(
        previousJob,
        params.jobMutationSnapshot.nowMs,
        params.jobMutationSnapshot.scheduler?.config.userTimezone,
      ) ?? previousJob.state.nextRunAtMs;
    if (fromMs !== undefined) {
      await state.deps.rescheduleDeferredSessionEvents?.(committedJob.id, fromMs, toMs);
    }
  }
  return committedJob;
}
