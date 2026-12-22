import { isDeepStrictEqual } from "node:util";
import { areGatewayAuthGrantsEquivalent } from "../../gateway/auth-policy.js";
import { resolveMissingOperatorScope } from "../../shared/operator-scope-compat.js";
import {
  noteActiveCronJobNonTimingEdit,
  type WatcherMatch,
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
import { findJobOrThrow, isJobEnabled } from "./jobs-scheduling.js";
import {
  cronJobMessageActionAuthorityInputsEqual,
  cronJobMessageToolAuthorityInputsEqual,
  resolveCronJobRunRevision,
} from "./jobs-tool-policy.js";
import { publishCronRunReceiptMutation } from "./run-receipts.js";
import { emit, type CronServiceState, type CronAddOptions } from "./state.js";
import { persistCronJobMutation, type captureCronJobMutationSource } from "./store.js";

type WatcherSource = NonNullable<CronStoredJob["operatorSource"]>["source"];

function watcherGrantSnapshot(source: WatcherSource, bothDirect: boolean) {
  const { snapshot } = source;
  if (snapshot.sourceIngress === "principal") {
    return snapshot;
  }
  const { sourceIngress: _ingress, scopes: _scopes, authPolicy, device, ...grant } = snapshot;
  const { browserOrigin: _origin, grantGeneration: _generation, ...policy } = authPolicy;
  const canSwitchDevice = bothDirect && !snapshot.grant && isIndependentOperator(source);
  return { ...grant, authPolicy: policy, device: canSwitchDevice ? undefined : device };
}

function watcherGrantGeneration({ snapshot }: WatcherSource) {
  const policy = snapshot.authPolicy;
  return policy?.browserOrigin
    ? policy.grantGeneration.replace(
        /^\{"browserOriginAllowed":true,/u,
        '{"browserOriginAllowed":undefined,',
      )
    : (policy?.grantGeneration ?? "");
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
    !areGatewayAuthGrantsEquivalent(
      watcherGrantGeneration(before),
      watcherGrantGeneration(after),
    ) ||
    !isDeepStrictEqual(before.snapshot.modelPolicy, after.snapshot.modelPolicy) ||
    !isDeepStrictEqual(before.snapshot.rolePolicy, after.snapshot.rolePolicy) ||
    before.snapshot.assignedRole !== after.snapshot.assignedRole ||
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
    !("participationCeiling" in snapshot && snapshot.participationCeiling)
  );
}

function matchesWatcherSource(
  previous: CronStoredJob,
  saved: CronStoredJob,
  change: { cadenceEdit: boolean; deliveryOnly: boolean; metadataOnly: boolean },
): boolean {
  const { cadenceEdit, deliveryOnly, metadataOnly } = change;
  const before = previous.operatorSource;
  const after = saved.operatorSource;
  if (
    isDeepStrictEqual(before?.source, after?.source) &&
    (!deliveryOnly || before?.directGatewayCapture === after?.directGatewayCapture)
  ) {
    return true;
  }
  if (
    after?.source.kind !== "gateway" ||
    after.directGatewayCapture === false ||
    before?.directGatewayCapture === false
  ) {
    return false;
  }
  const intervalEdit =
    cadenceEdit &&
    previous.schedule.kind === "every" &&
    saved.schedule.kind === "every" &&
    saved.schedule.everyMs !== previous.schedule.everyMs;
  if (!before) {
    const canAttach = after.source.snapshot.grant
      ? intervalEdit && after.directGatewayCapture
      : intervalEdit || (after.directGatewayCapture && (cadenceEdit || metadataOnly));
    return Boolean(canAttach && isIndependentOperator(after.source));
  }
  if (before.source.kind !== "gateway" || before.source.agentId !== after.source.agentId) {
    return false;
  }
  const bothDirect = before.directGatewayCapture === true && after.directGatewayCapture === true;
  const directRefresh = !cadenceEdit && after.directGatewayCapture === true;
  const grantChanged = watcherGrantChanged(previous, saved);
  const sameGrant =
    bothDirect || directRefresh
      ? !grantChanged &&
        isDeepStrictEqual(
          watcherGrantSnapshot(before.source, bothDirect),
          watcherGrantSnapshot(after.source, bothDirect),
        )
      : isDeepStrictEqual(before.source.snapshot, after.source.snapshot);
  if (deliveryOnly) {
    return directRefresh && sameGrant && (bothDirect || isIndependentOperator(before.source));
  }
  if (sameGrant && (intervalEdit || after.directGatewayCapture)) {
    return true;
  }
  if (grantChanged) {
    return false;
  }
  return (
    bothDirect &&
    !before.source.snapshot.grant &&
    !after.source.snapshot.grant &&
    isIndependentOperator(before.source) &&
    isIndependentOperator(after.source) &&
    before.source.snapshot.profileId === after.source.snapshot.profileId
  );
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
    !isDeepStrictEqual(previousJob.trigger, nextJob.trigger) ||
    !isDeepStrictEqual(previousJob.state.triggerState, nextJob.state.triggerState) ||
    ((previousJob.payload.kind === "script" || nextJob.payload.kind === "script") &&
      !isDeepStrictEqual(previousJob.payload, nextJob.payload));
  const edit = jobMutation.kind === "update" ? jobMutation.patch : jobMutation.input;
  const scheduleChanged =
    !cronSchedulingInputsEqual(previousJob, nextJob) ||
    previousJob.trigger?.once !== nextJob.trigger?.once ||
    (edit.state?.nextRunAtMs !== undefined &&
      previousJob.state.nextRunAtMs !== nextJob.state.nextRunAtMs);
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
  const ownerChanged = previousJob.ownerProfileId !== nextJob.ownerProfileId;
  const { runningAtMs, nextRunAtMs } = previousJob.state;
  const runningOnce =
    previousJob.trigger?.once === true &&
    runningAtMs !== undefined &&
    (previousJob.schedule.kind === "every" || previousJob.schedule.kind === "cron");
  const profile =
    previousJob.operatorSource?.source.snapshot.profileId ?? previousJob.ownerProfileId;
  const otherEditor = params.editorProfileId && profile && params.editorProfileId !== profile;
  function resolveTaskMatch(saved: CronStoredJob, deliveryChanged: boolean): WatcherMatch {
    if (ownerChanged || (scheduleChanged && otherEditor)) {
      return { completion: "blocked", retryReplacement: true };
    }
    const previous = previousJob.schedule;
    const requested = edit.schedule;
    const schedule = saved.schedule;
    const intervalEdit =
      previous.kind === "every" &&
      requested?.kind === "every" &&
      requested.everyMs !== previous.everyMs &&
      requested.anchorMs === undefined;
    const timingEdit =
      scheduleChanged &&
      edit.state === undefined &&
      previousJob.state.runningScheduleChangeId === undefined;
    const cadenceEdit =
      timingEdit &&
      (intervalEdit ||
        (previous.kind === "cron" &&
          requested?.kind === "cron" &&
          schedule.kind === "cron" &&
          schedule.expr !== previous.expr &&
          schedule.tz === previous.tz &&
          (requested.staggerMs === undefined || schedule.staggerMs === previous.staggerMs)));
    const pacingEdit =
      timingEdit &&
      !isDeepStrictEqual(saved.pacing, previousJob.pacing) &&
      cronSchedulingInputsEqual({ ...saved, pacing: previousJob.pacing }, previousJob);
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
      (scheduleChanged && !cadenceEdit) ||
      resolveCronJobRunRevision({
        ...comparison,
        name: saved.payload.kind === "command" || revisedTurn ? previousJob.name : saved.name,
        payload: revisedTurn ? previousJob.payload : saved.payload,
      }) !== resolveCronJobRunRevision(previousJob);
    const deliveryOnly = !scheduleChanged && deliveryChanged;
    const sameSource = matchesWatcherSource(previousJob, saved, {
      cadenceEdit: cadenceEdit || pacingEdit,
      deliveryOnly,
      metadataOnly:
        !otherEditor &&
        !scheduleChanged &&
        !deliveryChanged &&
        previousJob.enabled &&
        edit.state === undefined &&
        previousJob.state.runningScheduleChangeId === undefined,
    });
    const canDisarm =
      sameSource &&
      (!scheduleChanged || cadenceEdit || pacingEdit) &&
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
      retryReplacement: retryReplacement || (!revisedTurn && !sameSource && !deliveryOnly),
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
      scheduleChanged: scheduleChanged || ownerChanged || replacesPendingCheck,
    },
    afterCommit: () => {
      const committedJob = findJobOrThrow(state, nextJob.id);
      const deliveryChanged = !isDeepStrictEqual(previousJob.delivery, committedJob.delivery);
      const match: WatcherMatch = runningOnce
        ? resolveTaskMatch(committedJob, deliveryChanged)
        : { completion: "blocked", retryReplacement: true };
      const timing = scheduleChanged || ownerChanged || replacesPendingCheck || triggerStateChanged;
      publishCronRunReceiptMutation({
        jobId: nextJob.id,
        messageActionAuthorityChanged,
        messageSourceAuthorityChanged,
        scheduleChanged: timing,
        onceIntervalChangeId:
          match.completion === "transfer" ? committedJob.state.runningScheduleChangeId : undefined,
      });
      if (
        !timing &&
        runningOnce &&
        (match.completion !== "transfer" || match.retryReplacement || deliveryChanged)
      ) {
        noteActiveCronJobNonTimingEdit(nextJob.id, match);
      }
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
