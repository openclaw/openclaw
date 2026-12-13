import { isDeepStrictEqual } from "node:util";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { operatorRefusalText, operatorRefusalTypeError } from "../../gateway/operator-refusal.js";
import { parseUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { isCronScriptClonerSource } from "../human-owner.js";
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
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
  CronToolsAllowProvenance,
} from "../types.js";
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

/** Snapshots the normalized permissions used by scheduled message access. */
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

/** Binds native requester authority to executable inputs using the canonical storage projection. */
export function resolveCronRequesterExecutionRevision(job: CronStoredJob): string {
  const {
    streamOperatorSource: _streamOperatorSource,
    createdActor: _createdActor,
    ownerProfileId: _ownerProfileId,
    ownerTransferPending: _ownerTransferPending,
    toolsAllowProvenance: _toolsAllowProvenance,
    ...executableJob
  } = job;
  return resolveCronJobRunRevision(executableJob);
}

/** Runtime auto-disable writes enabled into job_json without rebinding the owner's source. */
export function resolveCronOperatorExecutionRevision(job: CronStoredJob): string {
  return resolveCronRequesterExecutionRevision({ ...job, enabled: true });
}

/** A current grant for this exact job and recipient can survive a management-only handoff. */
export function canRetainCronRecipientSource(
  job: CronStoredJob,
  recipient: string | undefined,
  next = job,
): boolean {
  const sealed = job.operatorSource;
  return Boolean(
    recipient &&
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
    sealed.source.snapshot.profileId === recipient &&
    sealed.executionRevision === resolveCronOperatorExecutionRevision(job) &&
    sealed.executionRevision === resolveCronOperatorExecutionRevision(next),
  );
}

/**
 * Compare executable inputs using the copy's previous label and timing. The stored revision
 * still binds the actual name and schedule.
 */
export function resolveCronScriptCopyEditRevision(
  previous: CronStoredJob,
  next: CronStoredJob,
): string {
  return resolveCronOperatorExecutionRevision({
    ...next,
    name: previous.name,
    ...(isTimeScheduledJob(previous) && isTimeScheduledJob(next)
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

export function cronJobControlInputsEqual(previous: CronStoredJob, next: CronStoredJob): boolean {
  return (
    (previous.requiresOperatorSource || previous.name === next.name) &&
    resolveCronScriptCopyEditRevision(previous, next) ===
      resolveCronOperatorExecutionRevision(previous)
  );
}

/** Executable edits cannot borrow the previous creator's authenticated source. */
export function reconcileCronOperatorSource(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  captured?: NonNullable<CronStoredJob["operatorSource"]>["source"];
  capturedExecutionRevision?: string;
  /** The patched definition before the store adds cadence anchors and other scheduling facts. */
  requestedExecutionRevision?: string;
  /** Agent-less jobs run as the configured default agent, so they match on that agent. */
  defaultAgentId?: string;
}): void {
  const { job, previousJob } = params;
  if (!params.captured && !previousJob?.operatorSource && !job.requiresOperatorSource) {
    delete job.operatorSource;
    return;
  }
  const executionRevision = resolveCronOperatorExecutionRevision(job);
  const captured =
    params.capturedExecutionRevision === (params.requestedExecutionRevision ?? executionRevision)
      ? params.captured
      : undefined;
  if (params.captured && !captured) {
    throw new TypeError(
      "This automation changed before your edits could be saved. Review its latest settings before trying again.",
    );
  }
  const previous = previousJob?.operatorSource;
  if (
    job.requiresOperatorSource &&
    job.enabled &&
    (job.schedule.kind === "on-exit" || job.schedule.kind === "stream")
  ) {
    throw new TypeError(
      "Choose a time-based schedule before enabling this script copy. Its process watcher needs separate execution authority.",
    );
  }
  const source = captured ?? previous?.source;
  if (job.requiresOperatorSource && !isCronScriptClonerSource(job, source)) {
    // Pausing a broken copy or transferring management retires its source, never replaces it.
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
  const previousExecutionRevision =
    previousJob && resolveCronOperatorExecutionRevision(previousJob);
  if (!captured && previous && previous.executionRevision !== previousExecutionRevision) {
    if (!job.enabled && executionRevision === previousExecutionRevision) {
      job.operatorSource = previous;
      return;
    }
    throw operatorRefusalTypeError("automation-edit-sign-in", "change this automation");
  }
  const retained =
    previous &&
    previousJob &&
    previous.executionRevision === previousExecutionRevision &&
    (previousJob.requiresOperatorSource || job.name === previousJob.name) &&
    previousExecutionRevision === resolveCronScriptCopyEditRevision(previousJob, job);
  if (source?.kind === "gateway") {
    if (!captured && !retained) {
      throw operatorRefusalTypeError("automation-edit-sign-in", "change this automation");
    }
    if (tryResolveCronJobEffectiveAgentId(job, params.defaultAgentId) !== source.agentId) {
      throw new TypeError("The automation's authenticated source belongs to another agent.");
    }
    job.operatorSource = { source, executionRevision };
    return;
  }
  if (
    source &&
    (captured || retained) &&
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
  } else {
    delete job.operatorSource;
  }
}

/** Rebinds or clears authenticated requester facts after the complete mutation is known. */
export function reconcileCronChannelRequesterAuthority(params: {
  job: CronStoredJob;
  previousJob?: CronStoredJob;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  /** An explicit executable resave may refresh identity without changing the definition. */
  reauthorize?: boolean;
  /** Explicit cap replacement may refresh caller origin without changing the definition. */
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

  // Pausing or resuming does not change what runs, so it keeps the recorded requester.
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

  // A local operator capture is not an account requester. Keep that existing
  // origin only while both definitions still have operator admission; otherwise
  // normal requester reconciliation must narrow or clear it.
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
  // Validation-only guards must not look like an empty fresh capture: that
  // would erase an existing runtime ceiling during an otherwise routine edit.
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
  // Script copies derive their message grant at each start from the cloner, never the stored cap.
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
    // An account-scoped owner edit narrows operator authority to that owner; it never inherits it.
    // A dormant result keeps the account ceiling, so a later conversion cannot restore trusted authority.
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
    // A dormant account binding is still its ceiling. Dropping it would let
    // a later operator payload conversion silently adopt trusted authority.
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

/**
 * Stamps or clears the restrict-only exec pin alongside the cap it was
 * captured with. The pin exists only while the job grants canonical `exec`
 * from a creator surface whose exec capability was host-pinned; explicit cap
 * rewrites without that server-verified fact clear it, falling back to the
 * baseline unpinned exec policy.
 */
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
  // A wildcard cap carries the creator's exec pin like an explicit exec grant.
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

/** Reconciles runtime-owned opaque authority with the mutation that owns this write. */
export function reconcileRuntimeAuthority(params: {
  job: CronStoredJob;
  captured: boolean;
  runtimeAuthority?: CronRuntimeAuthority;
  explicitlyMutatesToolsAllow: boolean;
}): void {
  if (!cronJobUsesToolRuntime(params.job)) {
    // Runtime authority cannot survive a payload transition into a path that
    // does not execute the captured tool surface and later reappear on reuse.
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
      // A fresh exact-surface capture with no runtime authority intentionally
      // replaces any older runtime-specific grant instead of retaining it.
      delete params.job.runtimeAuthority;
    }
    return;
  }
  if (params.explicitlyMutatesToolsAllow) {
    // Explicit tool caps are a complete replacement. Runtime-owned authority
    // may be restored only by another authenticated exact-surface capture.
    if (params.job.runtimeAuthority) {
      params.job.runtimeAuthorityRecoveryRequired = true;
      delete params.job.runtimeAuthority;
    }
  }
}

/** Reconciles the scheduled policy, capture provenance, and exec pin as one cap-authority unit. */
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
