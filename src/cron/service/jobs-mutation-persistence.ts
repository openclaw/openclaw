import { isDeepStrictEqual } from "node:util";
import { resolveMissingOperatorScope } from "../../shared/operator-scope-compat.js";
import {
  noteActiveCronJobMessageSourceAuthorityMutation,
  noteActiveCronJobNonTimingEdit,
  noteActiveCronJobScheduleMutation,
  noteActiveCronJobTriggerMutation,
  requestActiveCronJobCancellation,
  type WatcherMatch,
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

type WatcherSource = NonNullable<CronStoredJob["operatorSource"]>["source"];

function watcherGrantSnapshot({ snapshot }: WatcherSource) {
  if (snapshot.sourceIngress === "principal") {
    return snapshot;
  }
  const { sourceIngress: _ingress, scopes: _scopes, authPolicy, ...grant } = snapshot;
  const { browserOrigin: _origin, grantGeneration: _generation, ...policy } = authPolicy;
  return { ...grant, authPolicy: policy };
}

function watcherGrantGeneration({ snapshot }: WatcherSource) {
  const policy = snapshot.authPolicy;
  return policy?.browserOrigin
    ? policy.grantGeneration.replace(
        /^\{"browserOriginAllowed":true,/u,
        '{"browserOriginAllowed":undefined,',
      )
    : policy?.grantGeneration;
}

function watcherGrantChanged(previous: CronStoredJob, saved: CronStoredJob) {
  const before = previous.operatorSource?.source;
  const after = saved.operatorSource?.source;
  if (!before || !after || before === after) {
    return false;
  }
  const oldScopes = before.snapshot.scopes;
  const newScopes = after.snapshot.scopes;
  return (
    before.snapshot.sharedGeneration !== after.snapshot.sharedGeneration ||
    watcherGrantGeneration(before) !== watcherGrantGeneration(after) ||
    resolveMissingOperatorScope(oldScopes, newScopes) !== null ||
    resolveMissingOperatorScope(newScopes, oldScopes) !== null
  );
}

function isIndependentOperator(source: WatcherSource) {
  const { snapshot } = source;
  return (
    source.kind === "gateway" &&
    snapshot.sourceIngress !== "principal" &&
    !snapshot.openclawIdPrincipal &&
    !snapshot.participationCeiling
  );
}

function resolveWatcherSourceMatch(
  previous: CronStoredJob,
  saved: CronStoredJob,
  change: { cadenceEdit: boolean; deliveryOnly: boolean; metadataOnly: boolean },
): WatcherMatch {
  const { cadenceEdit, deliveryOnly, metadataOnly } = change;
  const before = previous.operatorSource;
  const after = saved.operatorSource;
  if (isDeepStrictEqual(before?.source, after?.source)) {
    return "same";
  }
  if (
    after?.source.kind !== "gateway" ||
    after.directGatewayCapture === false ||
    before?.directGatewayCapture === false
  ) {
    return "replacement";
  }
  const intervalEdit = cadenceEdit && previous.schedule.kind === "every";
  if (!before) {
    const canAttach = after.source.snapshot.grant
      ? intervalEdit && after.directGatewayCapture
      : intervalEdit || (after.directGatewayCapture && (cadenceEdit || metadataOnly));
    return canAttach && isIndependentOperator(after.source) ? "same" : "replacement";
  }
  if (before.source.kind !== "gateway" || before.source.agentId !== after.source.agentId) {
    return "replacement";
  }
  const bothDirect = before.directGatewayCapture === true && after.directGatewayCapture === true;
  const directRefresh = !cadenceEdit && after.directGatewayCapture;
  const grantChanged = watcherGrantChanged(previous, saved);
  const sameGrant =
    bothDirect || directRefresh
      ? !grantChanged &&
        isDeepStrictEqual(watcherGrantSnapshot(before.source), watcherGrantSnapshot(after.source))
      : isDeepStrictEqual(before.source.snapshot, after.source.snapshot);
  if (sameGrant && (intervalEdit || bothDirect || (directRefresh && !deliveryOnly))) {
    return "same";
  }
  if (directRefresh && deliveryOnly && sameGrant && before.source.snapshot.grant) {
    return "retry-only";
  }
  if (cadenceEdit && grantChanged) {
    return "replacement";
  }
  return after.directGatewayCapture &&
    !before.source.snapshot.grant &&
    !after.source.snapshot.grant &&
    isIndependentOperator(before.source) &&
    isIndependentOperator(after.source) &&
    before.source.snapshot.profileId === after.source.snapshot.profileId &&
    (before.directGatewayCapture || (deliveryOnly && sameGrant))
    ? "same"
    : "replacement";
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
  const profile =
    previousJob.operatorSource?.source.snapshot.profileId ?? previousJob.ownerProfileId;
  const otherEditor = params.editorProfileId && profile && params.editorProfileId !== profile;
  const edit = jobMutation.kind === "update" ? jobMutation.patch : jobMutation.input;
  function resolveTaskMatch(saved: CronStoredJob, deliveryChanged: boolean): WatcherMatch {
    if (ownerChanged || (scheduleChanged && otherEditor)) {
      return "replacement";
    }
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
    const revisedTurn =
      !scheduleChanged &&
      previousJob.payload.kind === "agentTurn" &&
      saved.payload.kind === "agentTurn" &&
      saved.payload.model === previousJob.payload.model &&
      isDeepStrictEqual(saved.payload.fallbacks, previousJob.payload.fallbacks) &&
      (saved.name !== previousJob.name || !isDeepStrictEqual(saved.payload, previousJob.payload));
    if (
      (scheduleChanged && !cadenceEdit) ||
      resolveCronJobRunRevision({
        ...saved,
        name: saved.payload.kind === "command" || revisedTurn ? previousJob.name : saved.name,
        payload: revisedTurn ? previousJob.payload : saved.payload,
        delivery: previousJob.delivery,
        failureAlert: previousJob.failureAlert,
        schedule: previous,
      }) !== resolveCronJobRunRevision(previousJob)
    ) {
      return "replacement";
    }
    const match = resolveWatcherSourceMatch(previousJob, saved, {
      cadenceEdit,
      deliveryOnly: !scheduleChanged && deliveryChanged,
      metadataOnly:
        !otherEditor &&
        !scheduleChanged &&
        !deliveryChanged &&
        previousJob.enabled &&
        edit.state === undefined &&
        previousJob.state.runningScheduleChangeId === undefined,
    });
    return revisedTurn && match === "same" ? "retry-only" : match;
  }
  const replacesPendingCheck =
    runningOnce &&
    !scheduleChanged &&
    nextRunAtMs !== undefined &&
    nextRunAtMs > runningAtMs &&
    resolveTaskMatch(
      projectCronJobThroughStorageCodec(nextJob),
      !isDeepStrictEqual(previousJob.delivery, nextJob.delivery),
    ) === "replacement";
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
        const match = runningOnce ? resolveTaskMatch(committedJob, deliveryChanged) : "replacement";
        if (scheduleChanged || ownerChanged || replacesPendingCheck || triggerStateChanged) {
          noteActiveCronJobScheduleMutation(
            nextJob.id,
            match === "same" && !deliveryChanged
              ? committedJob.state.runningScheduleChangeId
              : undefined,
          );
        } else if (
          match !== "same" ||
          deliveryChanged ||
          (previousJob.schedule.kind === "cron" &&
            watcherGrantChanged(previousJob, committedJob)) ||
          (otherEditor &&
            edit.enabled === true &&
            previousJob.state.runningScheduleChangeId !== undefined)
        ) {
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
