import { isDeepStrictEqual } from "node:util";
import {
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
import { findJobOrThrow, isJobEnabled } from "./jobs-scheduling.js";
import {
  cronJobMessageActionAuthorityInputsEqual,
  cronJobMessageToolAuthorityInputsEqual,
  resolveCronJobRunRevision,
} from "./jobs-tool-policy.js";
import { publishCronRunReceiptMutation } from "./run-receipts.js";
import { emit, type CronServiceState, type CronAddOptions } from "./state.js";
import { persistCronJobMutation, type captureCronJobMutationSource } from "./store.js";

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
    !isDeepStrictEqual(previousJob.trigger, nextJob.trigger) ||
    !isDeepStrictEqual(previousJob.state.triggerState, nextJob.state.triggerState) ||
    ((previousJob.payload.kind === "script" || nextJob.payload.kind === "script") &&
      !isDeepStrictEqual(previousJob.payload, nextJob.payload));
  const scheduleChanged = !cronSchedulingInputsEqual(previousJob, nextJob);
  const messageActionAuthorityChanged =
    (isJobEnabled(previousJob) && !isJobEnabled(nextJob)) ||
    !cronJobMessageToolAuthorityInputsEqual(previousJob, nextJob);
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
    expectedJob: { id: previousJob.id, configRevision: resolveCronJobConfigRevision(previousJob) },
    jobMutation: params.jobMutation,
    jobMutationSnapshot: params.jobMutationSnapshot,
    suppressScheduledJobId: nextJob.id,
    receiptMutation: {
      jobId: nextJob.id,
      triggerStateChanged,
      scheduleChanged,
    },
    afterCommit: () => {
      const patch = params.jobMutation.kind === "update" ? params.jobMutation.patch : undefined;
      const committedJob = scheduleChanged ? findJobOrThrow(state, nextJob.id) : undefined;
      const oldSource = previousJob.operatorSource?.source;
      const newSource = committedJob?.operatorSource?.source;
      const intervalOnly =
        committedJob &&
        previousJob.ownerProfileId === committedJob.ownerProfileId &&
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
        resolveCronJobRunRevision({ ...committedJob, schedule: previousJob.schedule }) ===
          resolveCronJobRunRevision(previousJob);
      publishCronRunReceiptMutation({
        jobId: nextJob.id,
        messageActionAuthorityChanged,
        messageSourceAuthorityChanged,
        scheduleChanged,
        onceIntervalChangeId: intervalOnly ? committedJob.state.runningScheduleChangeId : undefined,
      });
      try {
        if (previousJob.ownerProfileId !== nextJob.ownerProfileId) {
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
  return findJobOrThrow(state, nextJob.id);
}
