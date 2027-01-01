import { isDeepStrictEqual } from "node:util";
import { intersectParticipationCeilings } from "../../agents/participation-ceiling.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { AUTOMATION_HANDOVER_REFUSED } from "../../gateway/operator-refusal.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronRunAdmissionSource } from "../run-authority.js";
import { cloneCronRuntimeAuthority, type CronRuntimeAuthority } from "../runtime-authority.js";
import {
  createTrustedCronScheduledToolPolicy,
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
  type CronScheduledToolPolicy,
} from "../scheduled-tool-policy.js";
import { GUEST_JOB_ERROR, UNREADABLE_GUEST_ID } from "../store/saved-login-retirement.js";
import {
  normalizeCronToolsAllowProvenance,
  resolveCronAuthenticatedCallerOrigin,
  resolveCronAuthenticatedChannelRequester,
} from "../tools-allow-provenance.js";
import { cronJobUsesToolRuntime, resolveCronRunToolsAllow } from "../tools-allow.js";
import type {
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
  CronToolsAllowProvenance,
} from "../types.js";
import type { CronSaver } from "./job-options.types.js";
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
    description: _description,
    lifetime: _lifetime,
    displayName: _displayName,
    ...definition
  } = job;
  return resolveCronJobConfigRevision(definition);
}

export function resolveCronRequesterExecutionRevision(job: CronStoredJob): string {
  const {
    openClawIdSuspension: _openClawIdSuspension,
    createdActor: _createdActor,
    ownerProfileId: _ownerProfileId,
    ownerTransferPending: _ownerTransferPending,
    toolsAllowProvenance: _toolsAllowProvenance,
    scopeLimit: _scopeLimit,
    accessSource: _accessSource,
    guestLimit: _guestLimit,
    ...executableJob
  } = job;
  return resolveCronJobRunRevision(executableJob);
}

function resolveCronOperatorExecutionRevision(job: CronStoredJob): string {
  return resolveCronRequesterExecutionRevision({ ...job, enabled: true });
}

function cronTaskRevision(job: CronStoredJob, previous: CronStoredJob): string {
  return resolveCronOperatorExecutionRevision({
    ...job,
    name: previous.payload.kind === "agentTurn" ? job.name : previous.name,
    ...(isTimeScheduledJob(previous) && isTimeScheduledJob(job)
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

export function cronTaskChanged(previous: CronStoredJob, next: CronStoredJob): boolean {
  return cronTaskRevision(next, previous) !== cronTaskRevision(previous, previous);
}

export function applyCronSaver(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  saver: CronSaver | undefined;
}): void {
  const { job, previousJob, saver } = params;
  const transferred = previousJob && previousJob.ownerProfileId !== job.ownerProfileId;
  if (transferred && job.ownerProfileId !== saver?.profileId) {
    throw new TypeError(AUTOMATION_HANDOVER_REFUSED);
  }
  if (!previousJob || transferred) {
    job.accessSource = { kind: "gateway", unsigned: true };
    delete job.useTransferredOwnerAccount;
    delete job.guestLimit;
  }
  if (!saver) {
    return;
  }
  if (!previousJob) {
    job.ownerProfileId = saver.profileId;
  }
  if (job.ownerProfileId !== saver.profileId) {
    return;
  }
  const changed =
    !previousJob ||
    transferred ||
    previousJob.ownerTransferPending ||
    cronTaskChanged(previousJob, job);
  delete job.ownerTransferPending;
  const restored = previousJob?.openClawIdSuspension && !job.openClawIdSuspension;
  if (!changed && !restored) {
    return;
  }
  if (
    saver.accessSource ||
    previousJob?.ownerTransferPending ||
    job.accessSource?.kind === "openclaw-id"
  ) {
    job.accessSource = saver.accessSource ?? { kind: "gateway" };
  }
  if (!changed) {
    return;
  }
  if (job.guestLimit?.profileId === UNREADABLE_GUEST_ID) {
    throw new TypeError(GUEST_JOB_ERROR);
  }
  if (saver.unsigned) {
    job.accessSource &&= { ...job.accessSource, unsigned: true };
  } else {
    const { unsigned: _unsigned, ...signed } = job.accessSource ?? { kind: "gateway" };
    job.accessSource = signed;
    if (
      (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent") &&
      (transferred || previousJob?.ownerTransferPending)
    ) {
      job.useTransferredOwnerAccount = true;
    }
  }
  if (saver.scopeLimit) {
    job.scopeLimit = saver.scopeLimit;
  } else {
    delete job.scopeLimit;
  }
  if (!saver.guestLimit) {
    delete job.guestLimit;
  } else if (!job.guestLimit) {
    job.guestLimit = saver.guestLimit;
  } else if (job.guestLimit.sessionKey === saver.guestLimit.sessionKey) {
    job.guestLimit = intersectParticipationCeilings(job.guestLimit, saver.guestLimit);
  }
  if (
    saver.channelRequester &&
    !cronJobUsesToolRuntime(job) &&
    (job.payload.kind === "command" || ["on-exit", "stream"].includes(job.schedule.kind))
  ) {
    job.toolsAllowProvenance = {
      version: 1,
      source: "authenticated-requester",
      channelRequester: saver.channelRequester,
    };
  }
}

export function reconcileCronChannelRequesterAuthority(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  reauthorize?: boolean;
  reauthorizeCallerOrigin?: boolean;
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
    resolveCronOperatorExecutionRevision(previousJob) ===
      resolveCronOperatorExecutionRevision(job) &&
    isDeepStrictEqual(previousJob.state.triggerState, job.state.triggerState);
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

  if (previousJob && !cronJobUsesToolRuntime(job) && !cronTaskChanged(previousJob, job)) {
    channelRequester = previous?.channelRequester;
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
  captured: boolean;
  runtimeAuthority?: CronRuntimeAuthority;
  explicitlyMutatesToolsAllow: boolean;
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
  if (params.explicitlyMutatesToolsAllow) {
    if (params.job.runtimeAuthority) {
      params.job.runtimeAuthorityRecoveryRequired = true;
      delete params.job.runtimeAuthority;
    }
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
