import { isDeepStrictEqual } from "node:util";
import {
  noteActiveCronJobDeliveryMutation,
  noteActiveCronJobMessageSourceAuthorityMutation,
  noteActiveCronJobScheduleMutation,
  noteActiveCronJobTriggerMutation,
  requestActiveCronJobCancellation,
} from "../active-jobs.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import type { CronJobMutation, CronJobMutationSnapshot } from "../store/job-mutations.types.js";
import { projectCronJobThroughStorageCodec } from "../store/row-codec.js";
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

function isIndependentOperator(source: NonNullable<CronStoredJob["operatorSource"]>["source"]) {
  const { snapshot } = source;
  return (
    source.kind === "gateway" &&
    snapshot.sourceIngress !== "principal" &&
    !snapshot.grant &&
    !snapshot.openclawIdPrincipal &&
    !snapshot.participationCeiling
  );
}

function sameWatcherSource(
  previous: CronStoredJob,
  saved: CronStoredJob,
  cadenceEdit: boolean,
  deliveryOnly: boolean,
) {
  const before = previous.operatorSource;
  const after = saved.operatorSource;
  if (isDeepStrictEqual(before?.source, after?.source)) {
    return true;
  }
  if (
    after?.source.kind !== "gateway" ||
    after.directGatewayCapture === false ||
    before?.directGatewayCapture === false
  ) {
    return false;
  }
  const intervalEdit = cadenceEdit && previous.schedule.kind === "every";
  if (!before) {
    return (
      cadenceEdit &&
      (intervalEdit || after.directGatewayCapture === true) &&
      isIndependentOperator(after.source)
    );
  }
  if (before.source.kind !== "gateway" || before.source.agentId !== after.source.agentId) {
    return false;
  }
  const sameGrant = isDeepStrictEqual(before.source.snapshot, after.source.snapshot);
  const bothDirect = before.directGatewayCapture === true && after.directGatewayCapture === true;
  if (sameGrant && (intervalEdit || bothDirect)) {
    return true;
  }
  return (
    after.directGatewayCapture === true &&
    isIndependentOperator(before.source) &&
    isIndependentOperator(after.source) &&
    before.source.snapshot.profileId === after.source.snapshot.profileId &&
    (before.directGatewayCapture === true || (deliveryOnly && sameGrant))
  );
}

export async function persistUpdatedJob(params: {
  state: CronServiceState;
  previousJob: CronStoredJob;
  nextJob: CronStoredJob;
  editorProfileId?: string;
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
  const scheduleChanged =
    (previousJob.trigger?.once === true) !== (nextJob.trigger?.once === true) ||
    !cronSchedulingInputsEqual(previousJob, nextJob) ||
    previousJob.state.scheduleActivatedAtMs !== nextJob.state.scheduleActivatedAtMs;
  const { runningAtMs, nextRunAtMs } = previousJob.state;
  const runningOnce =
    previousJob.trigger?.once === true &&
    runningAtMs !== undefined &&
    isRecurringTimeSchedule(previousJob.schedule);
  function matchesTask(saved: CronStoredJob, deliveryChanged: boolean) {
    const profile =
      previousJob.operatorSource?.source.snapshot.profileId ?? previousJob.ownerProfileId;
    if (ownerChanged || (params.editorProfileId && profile && params.editorProfileId !== profile)) {
      return false;
    }
    const edit = jobMutation.kind === "update" ? jobMutation.patch : jobMutation.input;
    const previous = previousJob.schedule;
    const requested = edit.schedule;
    const schedule = saved.schedule;
    const intervalEdit =
      previous.kind === "every" &&
      requested?.kind === "every" &&
      requested.everyMs !== previous.everyMs &&
      requested.anchorMs === undefined;
    const cadenceEdit =
      scheduleChanged &&
      edit.state === undefined &&
      previousJob.state.runningScheduleChangeId === undefined &&
      (intervalEdit ||
        (previous.kind === "cron" &&
          requested?.kind === "cron" &&
          schedule.kind === "cron" &&
          schedule.expr !== previous.expr &&
          schedule.tz === previous.tz &&
          (requested.staggerMs === undefined || schedule.staggerMs === previous.staggerMs)));
    return (
      (!scheduleChanged || cadenceEdit) &&
      sameWatcherSource(previousJob, saved, cadenceEdit, !scheduleChanged && deliveryChanged) &&
      resolveCronJobRunRevision({
        ...saved,
        name: previousJob.name,
        delivery: previousJob.delivery,
        schedule: previous,
      }) === resolveCronJobRunRevision(previousJob)
    );
  }
  const replacesPendingCheck =
    runningOnce &&
    !scheduleChanged &&
    nextRunAtMs !== undefined &&
    nextRunAtMs > runningAtMs &&
    !matchesTask(
      projectCronJobThroughStorageCodec(nextJob),
      !isDeepStrictEqual(previousJob.delivery, nextJob.delivery),
    );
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
  const disabling =
    params.jobMutation.kind === "update"
      ? params.jobMutation.patch.enabled === false
      : isJobEnabled(previousJob) && !isJobEnabled(nextJob);
  const keepOverflowForJobCreatedAtMs =
    !ownerChanged &&
    !disabling &&
    !isJobEnabled(previousJob) &&
    (!isJobEnabled(nextJob) ||
      (isRecurringTimeSchedule(nextJob.schedule) && !nextJob.trigger?.once))
      ? previousJob.createdAtMs
      : undefined;
  const recovered =
    !isJobEnabled(previousJob) && isJobEnabled(nextJob)
      ? await state.deps.discardDeferredSessionEvents?.(nextJob.id, keepOverflowForJobCreatedAtMs)
      : undefined;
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
      scheduleChanged: scheduleChanged || ownerChanged || replacesPendingCheck,
    },
    afterCommit: () => {
      if (messageSourceAuthorityChanged) {
        noteActiveCronJobMessageSourceAuthorityMutation(nextJob.id);
      }
      if (scheduleChanged || ownerChanged || runningOnce) {
        const committedJob = findJobOrThrow(state, nextJob.id);
        const deliveryChanged = !isDeepStrictEqual(previousJob.delivery, committedJob.delivery);
        const sameTask = runningOnce && matchesTask(committedJob, deliveryChanged);
        if (scheduleChanged || !sameTask) {
          noteActiveCronJobScheduleMutation(
            nextJob.id,
            sameTask && !deliveryChanged ? committedJob.state.runningScheduleChangeId : undefined,
          );
        } else if (deliveryChanged) {
          noteActiveCronJobDeliveryMutation(nextJob.id);
        }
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
  if (ownerChanged || !isJobEnabled(committedJob)) {
    await discardCommittedJobNotices(state, committedJob.id, keepOverflowForJobCreatedAtMs);
  } else if (recovered?.size && toMs !== undefined) {
    await state.deps.rescheduleDeferredSessionEvents?.(committedJob.id, recovered, toMs);
  } else if (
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
