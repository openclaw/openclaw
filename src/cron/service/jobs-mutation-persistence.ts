import { isDeepStrictEqual } from "node:util";
import { prepareKeyedStoreOptions } from "../../plugin-state/plugin-state-store.validation.js";
import {
  noteActiveCronJobMessageSourceAuthorityMutation,
  noteActiveCronJobNonTimingEdit,
  noteActiveCronJobOneShotMove,
  noteActiveCronJobScheduleMutation,
  noteActiveCronJobTriggerMutation,
  requestActiveCronJobCancellation,
  type WatcherMatch,
} from "../active-jobs.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import type { CronJobMutation, CronJobMutationSnapshot } from "../store/job-mutations.types.js";
import { CRON_DEFERRED_NOTICE_OWNER, cronDeferredNoticeKey } from "../store/paths.js";
import { projectCronJobThroughStorageCodec } from "../store/row-codec.js";
import {
  resolveCronAuthenticatedCallerOrigin,
  resolveCronAuthenticatedChannelRequester,
} from "../tools-allow-provenance.js";
import type { CronJob, CronStoredJob } from "../types.js";
import { movesOneShot } from "./jobs-mutation.js";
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
import { moveDeferredNotices, rescheduleDeferredNotices } from "./wake.js";

function hasRepeatingChecks(job: CronStoredJob) {
  return isJobEnabled(job) && isRecurringTimeSchedule(job.schedule) && job.trigger?.once !== true;
}

function watcherCompletionDelivery(job: CronStoredJob) {
  const { failureDestination: _failureDestination, ...delivery } = job.delivery ?? {};
  return delivery;
}

function watcherTaskPayload(payload: CronStoredJob["payload"]): CronStoredJob["payload"] {
  const tools = {
    toolsAllow: payload.toolsAllow,
    toolsAllowIsDefault: payload.toolsAllowIsDefault,
  };
  switch (payload.kind) {
    case "agentTurn":
      return {
        kind: payload.kind,
        message: payload.message,
        allowUnsafeExternalContent: payload.allowUnsafeExternalContent,
        externalContentSource: payload.externalContentSource,
        ...tools,
      };
    case "command":
      return {
        kind: payload.kind,
        argv: payload.argv,
        cwd: payload.cwd,
        ...(payload.env === undefined ? {} : { env: payload.env }),
        input: payload.input,
        ...tools,
      };
    default:
      return payload;
  }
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
  jobMutation: Extract<CronJobMutation, { kind: "add" | "update" }>;
  jobMutationSnapshot: CronJobMutationSnapshot;
}) {
  const { state, previousJob, nextJob, jobMutation } = params;
  const defaultAgentId = state.deps.resolveDefaultAgentId
    ? state.deps.resolveDefaultAgentId()
    : state.deps.defaultAgentId;
  resolveCronJobEffectiveAgentId(previousJob, defaultAgentId);
  resolveCronJobEffectiveAgentId(nextJob, defaultAgentId);
  const edit = jobMutation.kind === "update" ? jobMutation.patch : jobMutation.input;

  const triggerStateChanged =
    previousJob.trigger?.script !== nextJob.trigger?.script ||
    !isDeepStrictEqual(previousJob.state.triggerState, nextJob.state.triggerState) ||
    ((previousJob.payload.kind === "script" || nextJob.payload.kind === "script") &&
      !isDeepStrictEqual(previousJob.payload, nextJob.payload));
  const ownerChanged = previousJob.ownerProfileId !== nextJob.ownerProfileId;
  const scheduleChanged =
    (previousJob.trigger?.once === true) !== (nextJob.trigger?.once === true) ||
    !cronSchedulingInputsEqual(previousJob, nextJob) ||
    previousJob.state.scheduleActivatedAtMs !== nextJob.state.scheduleActivatedAtMs ||
    (edit.state?.nextRunAtMs !== undefined &&
      previousJob.state.nextRunAtMs !== nextJob.state.nextRunAtMs);
  const { runningAtMs, nextRunAtMs } = previousJob.state;
  const runningOnce =
    previousJob.trigger?.once === true &&
    runningAtMs !== undefined &&
    isRecurringTimeSchedule(previousJob.schedule);
  const profile = previousJob.ownerProfileId;
  const otherEditor = params.editorProfileId && profile && params.editorProfileId !== profile;
  function resolveTaskMatch(saved: CronStoredJob, deliveryChanged: boolean): WatcherMatch {
    if (ownerChanged || (scheduleChanged && otherEditor)) {
      return { completion: "blocked", retryReplacement: true };
    }
    const previous = previousJob.schedule;
    const timingEdit =
      scheduleChanged &&
      (edit.state === undefined ||
        (!Object.hasOwn(edit.state, "nextRunAtMs") &&
          isDeepStrictEqual({ ...previousJob.state, ...edit.state }, previousJob.state))) &&
      isRecurringTimeSchedule(saved.schedule);
    const revisedTurn =
      !scheduleChanged &&
      previousJob.payload.kind === "agentTurn" &&
      saved.payload.kind === "agentTurn" &&
      saved.payload.model === previousJob.payload.model &&
      isDeepStrictEqual(saved.payload.fallbacks, previousJob.payload.fallbacks) &&
      (saved.name !== previousJob.name || !isDeepStrictEqual(saved.payload, previousJob.payload));
    const comparison = {
      ...saved,
      delivery: previousJob.delivery,
      failureAlert: previousJob.failureAlert,
      schedule: previous,
    };
    const retryReplacement =
      resolveCronJobRunRevision({
        ...comparison,
        name: saved.payload.kind === "command" || revisedTurn ? previousJob.name : saved.name,
        payload: revisedTurn ? previousJob.payload : saved.payload,
      }) !== resolveCronJobRunRevision(previousJob);
    const deliveryOnly = !scheduleChanged && deliveryChanged;
    const sameRights = isDeepStrictEqual(previousJob.scopeLimit, saved.scopeLimit);
    const canDisarm =
      sameRights &&
      (!scheduleChanged || timingEdit) &&
      !(
        otherEditor &&
        edit.enabled === true &&
        previousJob.state.runningScheduleChangeId !== undefined
      ) &&
      resolveCronJobRunRevision({
        ...comparison,
        name: previousJob.name,
        payload: watcherTaskPayload(saved.payload),
        activeHours: previousJob.activeHours,
        idleOnly: previousJob.idleOnly,
        wakeMode: previousJob.wakeMode,
        deleteAfterRun: previousJob.deleteAfterRun,
        pacing: previousJob.pacing,
      }) ===
        resolveCronJobRunRevision({
          ...previousJob,
          payload: watcherTaskPayload(previousJob.payload),
        });
    const sameCompletionDelivery =
      !deliveryChanged ||
      isDeepStrictEqual(watcherCompletionDelivery(previousJob), watcherCompletionDelivery(saved));
    return {
      completion: !canDisarm ? "blocked" : sameCompletionDelivery ? "transfer" : "current",
      retryReplacement: retryReplacement || (!revisedTurn && !sameRights && !deliveryOnly),
    };
  }
  const pendingMatch =
    runningOnce && !scheduleChanged && nextRunAtMs !== undefined && nextRunAtMs > runningAtMs
      ? resolveTaskMatch(
          projectCronJobThroughStorageCodec(nextJob),
          !isDeepStrictEqual(previousJob.delivery, nextJob.delivery),
        )
      : undefined;
  const replacesPendingCheck =
    pendingMatch?.retryReplacement === true && pendingMatch.completion === "blocked";
  const messageSourceAuthorityChanged =
    !isDeepStrictEqual(previousJob.scopeLimit, nextJob.scopeLimit) ||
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
    jobMutation,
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
      scheduleChanged: scheduleChanged || ownerChanged || replacesPendingCheck,
    },
    afterCommit: () => {
      if (messageSourceAuthorityChanged) {
        noteActiveCronJobMessageSourceAuthorityMutation(nextJob.id);
      }
      if (movesOneShot(previousJob, nextJob)) {
        noteActiveCronJobOneShotMove(nextJob.id);
      }
      if (scheduleChanged || ownerChanged || runningOnce) {
        const committedJob = findJobOrThrow(state, nextJob.id);
        const deliveryChanged = !isDeepStrictEqual(previousJob.delivery, committedJob.delivery);
        const match: WatcherMatch = runningOnce
          ? resolveTaskMatch(committedJob, deliveryChanged)
          : { completion: "blocked", retryReplacement: true };
        if (scheduleChanged || ownerChanged || replacesPendingCheck || triggerStateChanged) {
          noteActiveCronJobScheduleMutation(
            nextJob.id,
            match.completion === "transfer"
              ? committedJob.state.runningScheduleChangeId
              : undefined,
          );
        } else if (match.completion !== "transfer" || match.retryReplacement || deliveryChanged) {
          noteActiveCronJobNonTimingEdit(nextJob.id, match);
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
  if (discardAll || (!wasEnabled && pending)) {
    await discardCommittedJobNotices(state, committedJob.id, "live");
  } else if (touchesReceiver && wasEnabled) {
    const addsCondition = edit.trigger && committedJob.trigger;
    if (
      isTimeScheduledJob(previousJob) &&
      ((addsCondition &&
        [edit.schedule, edit.pacing, edit.activeHours].some((value) => value !== undefined)) ||
        !isDeepStrictEqual(previousJob.schedule, committedJob.schedule) ||
        !isDeepStrictEqual(previousJob.pacing, committedJob.pacing) ||
        !isDeepStrictEqual(previousJob.activeHours, committedJob.activeHours))
    ) {
      await rescheduleDeferredNotices(state, committedJob, previousJob);
    }
    if (addsCondition) {
      await moveDeferredNotices(state, previousJob);
    }
  }
  return committedJob;
}
