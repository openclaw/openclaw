import { isDeepStrictEqual } from "node:util";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { AutomationEditError, operatorRefusalText } from "../../gateway/operator-refusal.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { parseUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { resolveCronJobEffectiveAgentId, tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { cronJobNameEntersPrompt, resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveScheduledRequester } from "../execution-context.js";
import {
  clearCronOwnerAccountPins,
  cronJobRequiresHostAdmin,
  isCronScriptClonerSource,
} from "../human-owner.js";
import {
  cronOperatorSnapshotMatchesOwner,
  cronOperatorSourcesHaveSameRequester,
  cronPersonalProfileMatchesOwner,
  retainCronOperatorSource,
} from "../operator-source-retention.js";
import { resolveCronRunAdmissionSource } from "../run-authority.js";
import { cloneCronRuntimeAuthority, type CronRuntimeAuthority } from "../runtime-authority.js";
import {
  createTrustedCronScheduledToolPolicy,
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
  type CronScheduledToolPolicy,
} from "../scheduled-tool-policy.js";
import { isCronOperatorSourceParent } from "../session-target.js";
import {
  normalizeCronToolsAllowProvenance,
  resolveCronAuthenticatedCallerOrigin,
  resolveCronAuthenticatedChannelRequester,
} from "../tools-allow-provenance.js";
import { cronJobUsesToolRuntime, resolveCronRunToolsAllow } from "../tools-allow.js";
import type {
  CronJobPatch,
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
  CronToolsAllowProvenance,
} from "../types.js";
import { cloneCronJobForMutation } from "./jobs-mutation.js";
import { isTimeScheduledJob } from "./jobs-scheduling.js";
import type { CronAddOptions, CronUpdateOptions } from "./state.js";

function resolveCronJobScheduledMessagePolicy(job: CronStoredJob) {
  const toolsAllow = resolveCronRunToolsAllow(job);
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  return cronJobUsesToolRuntime(job) && policy && isRuntimeToolAllowed("message", toolsAllow)
    ? policy
    : undefined;
}

function resolveCronJobMessageActionAuthorityInputs(job: CronStoredJob) {
  const policy = resolveCronJobScheduledMessagePolicy(job);
  if (!policy) {
    return undefined;
  }
  const channelRequester = resolveCronAuthenticatedChannelRequester(job);
  const callerOrigin = normalizeCronScheduledToolCallerOrigin(
    job.toolsAllowProvenance?.callerOrigin,
  );
  return {
    policy,
    ...(policy.mode === "account"
      ? {
          callerOrigin,
          ...(channelRequester || callerOrigin.kind !== "unknown"
            ? {
                ...(channelRequester ? { channelRequester } : {}),
                executableRevision: resolveCronRequesterExecutionRevision(job),
              }
            : {}),
        }
      : {}),
  };
}

export function cronJobMessageActionAuthorityInputsEqual(
  previous: CronStoredJob,
  next: CronStoredJob,
): boolean {
  return isDeepStrictEqual(
    resolveCronJobMessageActionAuthorityInputs(previous),
    resolveCronJobMessageActionAuthorityInputs(next),
  );
}

export function resolveCronJobRunRevision(job: CronStoredJob): string {
  const {
    operatorSource: _operatorSource,
    description: _description,
    displayName: _displayName,
    ...definition
  } = job;
  return resolveCronJobConfigRevision(definition);
}

export function resolveCronRequesterExecutionRevision(job: CronStoredJob): string {
  const {
    openClawIdSuspension: _openClawIdSuspension,
    streamOperatorSource: _streamOperatorSource,
    createdActor: _createdActor,
    ownerProfileId: _ownerProfileId,
    ownerTransferPending: _ownerTransferPending,
    toolsAllowProvenance: _toolsAllowProvenance,
    ...executableJob
  } = job;
  return resolveCronJobRunRevision(executableJob);
}

export function resolveCronOperatorExecutionRevision(job: CronStoredJob): string {
  return resolveCronRequesterExecutionRevision({ ...job, enabled: true });
}

function cronRecipientSource(job: CronStoredJob, recipient: string | undefined) {
  const sealed = job.operatorSource;
  return recipient &&
    !job.ownerTransferPending &&
    !job.requiresOperatorSource &&
    !job.runtimeAuthority &&
    !job.runtimeAuthorityRecoveryRequired &&
    !job.streamOperatorSource &&
    job.schedule.kind !== "stream" &&
    job.schedule.kind !== "on-exit" &&
    job.payload.kind === "agentTurn" &&
    !job.toolsAllowProvenance?.channelRequester &&
    !job.inferenceBinding &&
    [job.payload.model, ...(job.payload.fallbacks ?? [])].every((ref) => {
      const pin = ref && splitTrailingAuthProfile(ref).profile;
      return !pin || parseUserModelAuthProfileId(pin)?.ownerProfileId === recipient;
    }) &&
    (job.useTransferredOwnerAccount ||
      (job.sessionTarget === "isolated" && !job.sourceConversation)) &&
    sealed?.source.kind === "gateway" &&
    sealed.source.snapshot.profileId === recipient
    ? sealed
    : undefined;
}

export function cronJobUsesCurrentOwnerAccount(
  job: CronStoredJob,
  fresh: NonNullable<CronStoredJob["operatorSource"]>["source"] | undefined,
): boolean {
  const sealed = job.operatorSource;
  if (
    !fresh ||
    fresh.kind !== "gateway" ||
    sealed?.source.kind !== "gateway" ||
    job.ownerProfileId !== fresh.snapshot.profileId ||
    sealed.source.agentId !== fresh.agentId ||
    !isDeepStrictEqual(sealed.source.snapshot, fresh.snapshot) ||
    sealed.executionRevision !== resolveCronOperatorExecutionRevision(job) ||
    job.pendingOwnerProfileId ||
    job.ownerTransferPending ||
    job.inferenceBinding ||
    job.systemEventAccount ||
    job.toolsAllowProvenance?.channelRequester ||
    job.scheduledToolPolicy?.mode === "account" ||
    !job.useTransferredOwnerAccount
  ) {
    return false;
  }
  return (
    job.payload.kind !== "agentTurn" ||
    [job.payload.model, ...(job.payload.fallbacks ?? [])].every((ref) => {
      const pin = ref && splitTrailingAuthProfile(ref).profile;
      return !pin || parseUserModelAuthProfileId(pin)?.ownerProfileId === job.ownerProfileId;
    })
  );
}

export function canRetainCronRecipientSource(
  job: CronStoredJob,
  recipient: string | undefined,
  next = job,
): boolean {
  if (recipient === GATEWAY_OWNER_PROFILE_ID && job.ownerProfileId !== recipient) {
    return false;
  }
  const sealed = cronRecipientSource(job, recipient);
  return Boolean(
    sealed &&
    sealed.executionRevision === resolveCronOperatorExecutionRevision(job) &&
    (next === job || sealed.executionRevision === resolveCronOperatorExecutionRevision(next)),
  );
}

export function isCronReceivingOwnerSource(
  source: NonNullable<CronStoredJob["operatorSource"]>["source"] | undefined,
  recipient: string | undefined,
  job: CronStoredJob,
  patch?: CronJobPatch,
  resolveProfileId?: (profileId: string) => string | undefined,
): boolean {
  return (
    source?.kind === "gateway" &&
    cronOperatorSnapshotMatchesOwner(source.snapshot, recipient, resolveProfileId) &&
    operatorScopeSatisfied("operator.write", source.snapshot.scopes) &&
    (!cronJobRequiresHostAdmin(job, patch) ||
      operatorScopeSatisfied("operator.admin", source.snapshot.scopes))
  );
}

export function cronOwnerDeviceSource(job: CronStoredJob) {
  const snapshot = job.operatorSource?.source.snapshot;
  return snapshot?.openclawIdPrincipal?.authority &&
    snapshot.sourceIngress === "control-ui" &&
    !snapshot.participationCeiling &&
    !job.useTransferredOwnerAccount &&
    !job.owner &&
    !job.trigger &&
    isTimeScheduledJob(job) &&
    job.createdActor?.type === "human" &&
    job.createdActor.source === "profile" &&
    job.createdActor.id === job.ownerProfileId
    ? cronRecipientSource(job, job.ownerProfileId)
    : undefined;
}

function resolveCronScriptCopyEditRevision(previous: CronStoredJob, next: CronStoredJob): string {
  return resolveCronOperatorExecutionRevision({
    ...next,
    name: previous.name,
    ...(isTimeScheduledJob(previous) &&
    isTimeScheduledJob(next) &&
    isDeepStrictEqual(previous.trigger, next.trigger)
      ? {
          schedule: previous.schedule,
          deleteAfterRun: previous.deleteAfterRun,
          pacing: previous.pacing,
          activeHours: previous.activeHours,
          idleOnly: previous.idleOnly,
        }
      : {}),
  });
}

function runtimeAuthoritiesEqual(
  previous: CronRuntimeAuthority | undefined,
  next: CronRuntimeAuthority | undefined,
) {
  if (previous === next) {
    return true;
  }
  if (!previous || !next) {
    return false;
  }
  const a = cloneCronRuntimeAuthority(previous);
  const b = cloneCronRuntimeAuthority(next);
  return a !== undefined && b !== undefined && isDeepStrictEqual(a, b);
}

export function resolveCronExecutionChanges(
  previous: CronStoredJob,
  next: CronStoredJob,
  defaultAgentId?: string,
) {
  const nextAgentId = tryResolveCronJobEffectiveAgentId(next, defaultAgentId);
  const scriptExecutionChanged =
    (next.enabled &&
      previous.operatorSource !== undefined &&
      nextAgentId !== undefined &&
      nextAgentId !== previous.operatorSource.source.agentId) ||
    resolveCronScriptCopyEditRevision(previous, next) !==
      resolveCronOperatorExecutionRevision(previous) ||
    ((next.payload.kind === "script" || next.trigger !== undefined) &&
      !isDeepStrictEqual(previous.state.triggerState, next.state.triggerState));
  return {
    scriptExecutionChanged,
    executionChanged:
      (cronJobNameEntersPrompt(next) && next.name !== previous.name) ||
      scriptExecutionChanged ||
      !runtimeAuthoritiesEqual(previous.runtimeAuthority, next.runtimeAuthority) ||
      previous.runtimeAuthorityRecoveryRequired !== next.runtimeAuthorityRecoveryRequired,
  };
}

export function cronPendingAssignmentChangesExecution(
  previous: CronStoredJob,
  next: CronStoredJob,
  defaultAgentId?: string,
): boolean {
  const assignment = cloneCronJobForMutation(previous);
  assignment.ownerProfileId = next.ownerProfileId;
  clearCronOwnerAccountPins(assignment);
  reconcileRuntimeAuthority({
    job: assignment,
    previousJob: previous,
    captured: false,
    explicitlyMutatesToolsAllow: false,
    defaultAgentId,
  });
  return resolveCronExecutionChanges(assignment, next, defaultAgentId).executionChanged;
}

export function clearCronInferenceBinding(
  previous: CronStoredJob,
  next: CronStoredJob,
  patch: CronJobPatch | undefined,
  defaultAgentId: string | undefined,
  explicit = false,
): void {
  if (!next.inferenceBinding) {
    return;
  }
  const modelSelection =
    patch?.payload?.kind === "agentTurn" && Object.hasOwn(patch.payload, "model")
      ? patch.payload
      : undefined;
  const passiveFormEcho =
    modelSelection?.message !== undefined &&
    !resolveCronExecutionChanges(previous, next, defaultAgentId).executionChanged;
  if (
    explicit ||
    (modelSelection && (modelSelection.model === null || !passiveFormEcho)) ||
    tryResolveCronJobEffectiveAgentId(previous, defaultAgentId) !==
      resolveCronJobEffectiveAgentId(next, defaultAgentId) ||
    ("model" in previous.payload ? previous.payload.model : undefined) !==
      ("model" in next.payload ? next.payload.model : undefined)
  ) {
    delete next.inferenceBinding;
  }
}

export function reconcileCronOperatorSource(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  captured?: NonNullable<CronStoredJob["operatorSource"]>["source"];
  operatorSourceCaller?: CronStoredJob["owner"];
  openClawIdEnabled?: boolean;
  capturedExecutionRevision?: string;
  capturedFresh?: boolean;
  requestedExecutionRevision?: string;
  directGatewayCapture?: boolean;
  ownerDeviceAction?: "replace";
  renewSignIn?: true;
  resolveProfileId?: (profileId: string) => string | undefined;
  defaultAgentId?: string;
}): void {
  const { job, previousJob } = params;
  if (!params.captured && !previousJob?.operatorSource && !job.requiresOperatorSource) {
    delete job.operatorSource;
    return;
  }
  const executionRevision = resolveCronOperatorExecutionRevision(job);
  let captured =
    params.capturedExecutionRevision === (params.requestedExecutionRevision ?? executionRevision)
      ? params.captured
      : undefined;
  let acceptedCapture = captured !== undefined;
  let retainsPreviousSource = false;
  const previous = previousJob?.operatorSource;
  const executionChanged =
    previousJob !== undefined &&
    resolveCronExecutionChanges(previousJob, job, params.defaultAgentId).executionChanged;
  if (executionChanged && params.capturedFresh !== true) {
    captured = undefined;
    acceptedCapture = false;
  }
  if (
    job.requiresOperatorSource &&
    job.enabled &&
    (job.schedule.kind === "on-exit" || job.schedule.kind === "stream")
  ) {
    throw new TypeError(
      "Choose a time-based schedule before enabling this script copy. Its process watcher needs separate execution authority.",
    );
  }
  let source = captured ?? previous?.source;
  if (
    previousJob &&
    previous &&
    !job.enabled &&
    previous.executionRevision !== executionRevision &&
    isDeepStrictEqual(source, previous.source) &&
    executionRevision === resolveCronOperatorExecutionRevision(previousJob) &&
    !executionChanged
  ) {
    job.operatorSource = previous;
    return;
  }
  if (previousJob) {
    const retained = retainCronOperatorSource({
      job: previousJob,
      currentExecutionRevision: resolveCronOperatorExecutionRevision(previousJob),
      executionChanged,
      fresh: captured,
      operatorSourceCaller: params.operatorSourceCaller,
      openClawIdEnabled: params.openClawIdEnabled,
      resolveProfileId: params.resolveProfileId,
      ownerDeviceAction: params.ownerDeviceAction,
      renewSignIn: params.capturedFresh && params.renewSignIn,
    });
    acceptedCapture = retained.retention !== "original" && retained.operatorSource !== undefined;
    retainsPreviousSource = retained.retention !== "fresh";
    captured = retained.operatorSource;
    source = captured ?? previous?.source;
  }
  if (job.requiresOperatorSource && !isCronScriptClonerSource(job, source)) {
    if (
      previousJob &&
      !params.captured &&
      (!job.enabled || job.ownerProfileId !== previousJob.ownerProfileId)
    ) {
      delete job.operatorSource;
      return;
    }
    throw new TypeError(
      operatorRefusalText("automation-script-source-required", "authorize this script"),
    );
  }
  if (source?.kind === "gateway") {
    if (
      !captured &&
      previous?.executionRevision !== executionRevision &&
      (!previousJob?.requiresOperatorSource ||
        previous?.executionRevision !== resolveCronScriptCopyEditRevision(previousJob, job))
    ) {
      throw new AutomationEditError("requester");
    }
    if (tryResolveCronJobEffectiveAgentId(job, params.defaultAgentId) !== source.agentId) {
      if (!job.enabled && previous && !executionChanged && retainsPreviousSource) {
        job.operatorSource = previous;
        return;
      }
      throw new TypeError("The automation's authenticated source belongs to another agent.");
    }
    const directGatewayCapture =
      previous && retainsPreviousSource && previous.directGatewayCapture !== undefined
        ? previous.directGatewayCapture
        : acceptedCapture && params.directGatewayCapture !== undefined
          ? params.directGatewayCapture
          : previous && isDeepStrictEqual(source, previous.source)
            ? previous.directGatewayCapture
            : undefined;
    job.operatorSource = {
      source,
      executionRevision,
      ...(job.trigger?.once && directGatewayCapture !== undefined ? { directGatewayCapture } : {}),
    };
    return;
  }
  if (
    source &&
    (captured || previous?.executionRevision === executionRevision) &&
    (job.payload.kind === "agentTurn" ||
      (source.snapshot.openclawIdPrincipal !== undefined &&
        (job.payload.kind === "script" || job.schedule.kind === "stream"))) &&
    job.owner?.sessionKey === source.sessionKey &&
    ((job.scheduledToolPolicy?.mode === "account" &&
      job.scheduledToolPolicy.ownerSessionKey === source.sessionKey) ||
      (source.snapshot.openclawIdPrincipal !== undefined &&
        job.schedule.kind === "stream" &&
        job.payload.kind === "command")) &&
    tryResolveCronJobEffectiveAgentId(job, params.defaultAgentId) === source.agentId &&
    isCronOperatorSourceParent(job, source.sessionKey)
  ) {
    job.operatorSource = { source, executionRevision };
  } else if (source?.snapshot.participationCeiling) {
    throw new TypeError(
      "Participant automation edits must retain authenticated execution authority.",
    );
  } else if (previous) {
    throw new AutomationEditError("requester");
  } else {
    delete job.operatorSource;
  }
}

export function reconcileCronChannelRequesterAuthority(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  reauthorize?: boolean;
  reauthorizeCallerOrigin?: boolean;
  defaultAgentId?: string;
}): void {
  const { job, previousJob } = params;
  if (
    !job.toolsAllowProvenance?.callerOrigin &&
    !job.toolsAllowProvenance?.channelRequester &&
    !previousJob?.toolsAllowProvenance?.callerOrigin &&
    !previousJob?.toolsAllowProvenance?.channelRequester &&
    !params.toolsAllowProvenance?.callerOrigin &&
    !params.toolsAllowProvenance?.channelRequester
  ) {
    return;
  }
  const captured = normalizeCronToolsAllowProvenance(params.toolsAllowProvenance);
  const current = normalizeCronToolsAllowProvenance(job.toolsAllowProvenance);
  const previous = normalizeCronToolsAllowProvenance(previousJob?.toolsAllowProvenance);
  const unchangedCap =
    previousJob !== undefined &&
    isDeepStrictEqual(previousJob.payload.toolsAllow, job.payload.toolsAllow) &&
    (previousJob.payload.toolsAllowIsDefault === true) ===
      (job.payload.toolsAllowIsDefault === true);
  const fullSurface =
    current?.source === "final-executable-surface"
      ? current
      : unchangedCap && previous?.source === "final-executable-surface"
        ? previous
        : undefined;

  const executionUnchanged =
    previousJob !== undefined &&
    !resolveCronExecutionChanges(previousJob, job, params.defaultAgentId).executionChanged;
  const acceptsCapture = !executionUnchanged || params.reauthorize === true;
  const acceptsCallerOriginCapture = !executionUnchanged || params.reauthorizeCallerOrigin === true;
  let callerOrigin =
    cronJobUsesToolRuntime(job) && acceptsCallerOriginCapture
      ? resolveCronAuthenticatedCallerOrigin({ ...job, toolsAllowProvenance: captured })
      : undefined;
  if (
    !callerOrigin &&
    (!acceptsCallerOriginCapture || params.toolsAllowProvenance?.callerOrigin === undefined) &&
    previousJob &&
    cronJobUsesToolRuntime(job) &&
    executionUnchanged
  ) {
    callerOrigin = resolveCronAuthenticatedCallerOrigin({
      ...job,
      toolsAllowProvenance: previous,
    });
  }
  let channelRequester =
    cronJobUsesToolRuntime(job) && acceptsCapture
      ? resolveCronAuthenticatedChannelRequester({ ...job, toolsAllowProvenance: captured })
      : undefined;
  if (
    !channelRequester &&
    (!acceptsCapture || params.toolsAllowProvenance?.channelRequester === undefined) &&
    previousJob &&
    cronJobUsesToolRuntime(job) &&
    executionUnchanged
  ) {
    channelRequester = resolveCronAuthenticatedChannelRequester({
      ...job,
      toolsAllowProvenance: previous,
    });
  }

  const operatorOrigin =
    previousJob &&
    resolveCronRunAdmissionSource(previousJob) === "operator-schedule" &&
    resolveCronRunAdmissionSource(job) === "operator-schedule"
      ? previous?.callerOrigin
      : undefined;
  if (fullSurface) {
    const {
      callerOrigin: _previousOrigin,
      channelRequester: _previousRequester,
      ...provenance
    } = fullSurface;
    job.toolsAllowProvenance = {
      ...provenance,
      callerOrigin: callerOrigin ?? operatorOrigin ?? { kind: "unknown" },
      ...(channelRequester ? { channelRequester } : {}),
    };
  } else if (callerOrigin) {
    job.toolsAllowProvenance = {
      version: 1,
      source: "authenticated-requester",
      callerOrigin,
      ...(channelRequester ? { channelRequester } : {}),
    };
  } else if (channelRequester) {
    job.toolsAllowProvenance = { version: 1, source: "authenticated-requester", channelRequester };
  } else {
    delete job.toolsAllowProvenance;
  }
}

export function consumeRuntimeAuthorityMutationOptions(
  opts: CronAddOptions | CronUpdateOptions | undefined,
): Pick<Parameters<typeof reconcileRuntimeAuthority>[0], "captured" | "runtimeAuthority"> {
  opts?.commitGuard?.();
  return {
    captured: opts?.captureRuntimeAuthority !== undefined,
    runtimeAuthority: opts?.captureRuntimeAuthority?.(),
  };
}

function stampScheduledToolPolicy(
  job: CronStoredJob,
  scheduledToolPolicy: CronScheduledToolPolicy | null | undefined,
): void {
  if (
    !cronJobUsesToolRuntime(job) ||
    job.payload.toolsAllow === undefined ||
    scheduledToolPolicy === null
  ) {
    delete job.scheduledToolPolicy;
    return;
  }
  const policy = scheduledToolPolicy ?? createTrustedCronScheduledToolPolicy();
  if (
    policy.mode === "account" &&
    (job.owner?.sessionKey !== policy.ownerSessionKey ||
      job.owner?.accountId !== policy.ownerAccountId)
  ) {
    throw new Error("scheduled account policy must match the persisted job owner");
  }
  job.scheduledToolPolicy = structuredClone(policy);
}

function reconcileScheduledToolPolicy(params: {
  job: CronStoredJob;
  previouslyUsedToolRuntime: boolean;
  explicitlyMutatesToolsAllow: boolean;
  scheduledToolPolicy?: CronScheduledToolPolicy | null;
}): void {
  const { job } = params;
  if (job.requiresOperatorSource) {
    delete job.scheduledToolPolicy;
    return;
  }
  const current = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.toolsAllow ?? [],
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  const callerPolicy = params.scheduledToolPolicy;
  if (current?.mode === "trusted" && callerPolicy?.mode === "account") {
    if (cronJobUsesToolRuntime(job) && job.payload.toolsAllow !== undefined) {
      stampScheduledToolPolicy(job, callerPolicy);
    } else if (
      job.owner?.sessionKey === callerPolicy.ownerSessionKey &&
      job.owner?.accountId === callerPolicy.ownerAccountId
    ) {
      job.scheduledToolPolicy = structuredClone(callerPolicy);
    } else {
      throw new Error("scheduled account policy must match the persisted job owner");
    }
    return;
  }
  if (!cronJobUsesToolRuntime(job) || job.payload.toolsAllow === undefined) {
    if (current?.mode === "account") {
      job.scheduledToolPolicy = current;
    } else {
      delete job.scheduledToolPolicy;
    }
    return;
  }
  if (current) {
    job.scheduledToolPolicy = current;
    return;
  }
  delete job.scheduledToolPolicy;
  if (params.explicitlyMutatesToolsAllow || !params.previouslyUsedToolRuntime) {
    stampScheduledToolPolicy(job, params.scheduledToolPolicy);
  }
}

function reconcileToolsAllowExecTarget(params: {
  job: CronStoredJob;
  explicitlyMutatesToolsAllow: boolean;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
}): void {
  const { job } = params;
  if (!cronJobUsesToolRuntime(job) || job.payload.toolsAllow === undefined) {
    delete job.toolsAllowExecTarget;
    delete job.toolsAllowExecTargetRequirement;
    return;
  }
  if (!params.explicitlyMutatesToolsAllow) {
    return;
  }
  const toolsAllow = job.payload.toolsAllow;
  const execIndex = toolsAllow.indexOf("exec");
  const grantIndex = execIndex === -1 && toolsAllow.includes("*") ? 0 : execIndex;
  if (params.toolsAllowExecTarget && grantIndex !== -1) {
    job.toolsAllowExecTarget = structuredClone(params.toolsAllowExecTarget);
    job.toolsAllowExecTargetRequirement = {
      version: 1,
      target: structuredClone(params.toolsAllowExecTarget),
      grantIndex,
    } satisfies CronToolsAllowExecTargetRequirement;
  } else {
    delete job.toolsAllowExecTarget;
    delete job.toolsAllowExecTargetRequirement;
  }
}

function reconcileToolsAllowProvenance(params: {
  job: CronStoredJob;
  explicitlyMutatesToolsAllow: boolean;
  toolsAllowProvenance?: CronToolsAllowProvenance;
}): void {
  if (!params.explicitlyMutatesToolsAllow) {
    return;
  }
  if (
    cronJobUsesToolRuntime(params.job) &&
    params.job.payload.toolsAllow !== undefined &&
    params.toolsAllowProvenance?.version === 1 &&
    params.toolsAllowProvenance.source === "final-executable-surface"
  ) {
    params.job.toolsAllowProvenance = structuredClone(params.toolsAllowProvenance);
    return;
  }
  delete params.job.toolsAllowProvenance;
}

export function reconcileRuntimeAuthority(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  captured: boolean;
  runtimeAuthority?: CronRuntimeAuthority;
  explicitlyMutatesToolsAllow: boolean;
  defaultAgentId?: string;
}): void {
  if (!cronJobUsesToolRuntime(params.job)) {
    delete params.job.runtimeAuthority;
    delete params.job.runtimeAuthorityRecoveryRequired;
    return;
  }
  if (params.captured) {
    delete params.job.runtimeAuthorityRecoveryRequired;
    const runtimeAuthority = params.runtimeAuthority
      ? cloneCronRuntimeAuthority(params.runtimeAuthority)
      : undefined;
    if (params.runtimeAuthority && !runtimeAuthority) {
      throw new TypeError("captured cron runtime authority is invalid");
    }
    if (runtimeAuthority) {
      params.job.runtimeAuthority = runtimeAuthority;
    } else {
      delete params.job.runtimeAuthority;
    }
    return;
  }
  if (
    (params.previousJob &&
      resolveCronExecutionChanges(params.previousJob, params.job, params.defaultAgentId)
        .executionChanged) ||
    (params.explicitlyMutatesToolsAllow &&
      (!params.previousJob ||
        !isDeepStrictEqual(params.previousJob.payload.toolsAllow, params.job.payload.toolsAllow)))
  ) {
    if (params.job.runtimeAuthority) {
      params.job.runtimeAuthorityRecoveryRequired = true;
      delete params.job.runtimeAuthority;
    }
  }
}

function cronRuntimeRequestersEqual(
  previous: CronStoredJob,
  next: CronStoredJob,
  resolveProfileId?: (profileId: string) => string | undefined,
): boolean {
  if (
    !isDeepStrictEqual(
      resolveCronAuthenticatedChannelRequester(previous),
      resolveCronAuthenticatedChannelRequester(next),
    )
  ) {
    return false;
  }
  const a = resolveScheduledRequester(previous);
  const b = resolveScheduledRequester(next);
  if (a.kind === "operator-source" && b.kind === "operator-source") {
    return cronOperatorSourcesHaveSameRequester(a.source, b.source);
  }
  const profile = a.kind === "profile" ? a : b.kind === "profile" ? b : undefined;
  const operator = a.kind === "operator-source" ? a : b.kind === "operator-source" ? b : undefined;
  if (profile && operator) {
    return cronPersonalProfileMatchesOwner(
      operator.source.snapshot.profileId,
      profile.profileId,
      resolveProfileId,
    );
  }
  return isDeepStrictEqual(a, b);
}

export function reconcileCronRuntimeRequesterAuthority(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  captured: boolean;
  resolveProfileId?: (profileId: string) => string | undefined;
}): void {
  if (
    !params.captured &&
    params.job.runtimeAuthority &&
    params.previousJob &&
    !cronRuntimeRequestersEqual(params.previousJob, params.job, params.resolveProfileId)
  ) {
    params.job.runtimeAuthorityRecoveryRequired = true;
    delete params.job.runtimeAuthority;
  }
}

export function reconcileToolsAllowAuthority(params: {
  job: CronStoredJob;
  previouslyUsedToolRuntime: boolean;
  explicitlyMutatesToolsAllow: boolean;
  scheduledToolPolicy?: CronScheduledToolPolicy | null;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
}): void {
  reconcileScheduledToolPolicy(params);
  reconcileToolsAllowProvenance(params);
  reconcileToolsAllowExecTarget(params);
}
