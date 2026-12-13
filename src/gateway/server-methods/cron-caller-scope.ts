import { sessionCreatorProfileId } from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../../cron/agent-id.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronRunAdmissionSource } from "../../cron/run-authority.js";
import type { CronRuntimeAuthority } from "../../cron/runtime-authority.js";
import {
  createAccountCronScheduledToolPolicy,
  createTrustedCronScheduledToolPolicy,
  type CronScheduledToolPolicy,
} from "../../cron/scheduled-tool-policy.js";
import {
  CRON_STREAM_EXEC_AUTHORITY_ERROR,
  type CronStreamExecPolicy,
} from "../../cron/stream-exec-authority.js";
import type {
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowProvenance,
} from "../../cron/types.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  consumeCronCreatorAuthorityGrant,
  resolveCronCreatorStreamExecPolicy,
  getCronManagementStreamExecPolicy,
  getCronManagementAuthority,
  getCronManagementCallerOrigin,
  getCronManagementChannelRequester,
  resolveCronCreatorAuthorityGrantProvenance,
} from "../cron-creator-authority-grant.js";
import type { CronCreatorAuthorityGrant } from "../cron-creator-authority-grant.types.js";
import { gatewayOperatorSnapshot } from "../operator-run-recovery-source.codec.js";
import { assertHumanCronJobAccess, assertHumanCronExecutionAccess } from "./cron-human-owner.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

/** Check stored and requested kinds: metadata-only edits must not revive command jobs. */
export function assertCronModelJobAllowed(
  client: GatewayClient | null,
  config: OpenClawConfig,
  job: Pick<CronJobCreate, "payload" | "schedule">,
  patch?: CronJobPatch,
): void {
  if (
    client?.internal?.agentRuntimeIdentity &&
    config.tools?.gatewayPolicy?.automations?.allowCommandJobs === false &&
    (job.payload.kind === "command" ||
      job.schedule.kind === "on-exit" ||
      patch?.payload?.kind === "command" ||
      patch?.schedule?.kind === "on-exit")
  ) {
    throw new TypeError(
      "Gateway tool policy denies model changes to or runs of command automations.",
    );
  }
}

/** Caller reminders cannot inherit a configured failure route outside their topic. */
export function assertCallerAutomationFailureAlertAllowed(
  job: Pick<CronJobCreate, "failureAlert">,
  scope: CronCallerScope | undefined,
): void {
  if (scope?.personalReminder && job.failureAlert !== false) {
    throw new TypeError("Caller automations require failure alerts to be disabled.");
  }
}

/** Scheduling rights do not permit retargeting or host-command jobs. */
export function assertCallerAutomationJobAllowed(
  job: CronJobCreate,
  scope: CronCallerScope | undefined,
): void {
  if (!scope?.personalReminder) {
    return;
  }
  assertCallerAutomationFailureAlertAllowed(job, scope);
  const origin = scope.personalReminderOrigin;
  const delivery = job.delivery;
  if (
    !scope.creatorProfileId ||
    !origin?.to ||
    job.agentId !== origin.agentId ||
    job.sessionKey !== scope.sessionKey ||
    !["current", "isolated"].includes(job.sessionTarget) ||
    !["at", "every", "cron"].includes(job.schedule.kind) ||
    job.payload.kind !== "agentTurn" ||
    job.payload.toolsAllowIsDefault === true ||
    !Array.isArray(job.payload.toolsAllow) ||
    job.payload.toolsAllow.includes("*") ||
    job.trigger !== undefined ||
    (delivery?.mode !== "announce" && delivery?.mode !== "none") ||
    delivery.channel !== "telegram" ||
    delivery.to !== origin.to ||
    normalizeAccountId(delivery.accountId) !== scope.accountId ||
    String(delivery.threadId ?? "") !== String(origin.threadId ?? "") ||
    delivery.target ||
    delivery.completionDestination ||
    delivery.failureDestination ||
    job.declarationKey
  ) {
    throw new TypeError(
      "Caller automations require a captured tool cap and the original Telegram conversation.",
    );
  }
}

export function resolveCronCreatorAuthorityCapture(
  callerScope: CronCallerScope | undefined,
):
  | { captureRuntimeAuthority: () => CronRuntimeAuthority | undefined; assertCurrent: () => void }
  | undefined {
  const grant = callerScope?.cronCreatorAuthorityGrant;
  if (!grant) {
    return undefined;
  }
  if (
    resolveCronCreatorAuthorityGrantProvenance(grant, grant.runId)?.capturesRuntimeAuthority ===
    false
  ) {
    return undefined;
  }
  if (callerScope.toolsAllowProvenance?.source !== "final-executable-surface") {
    throw new TypeError("cron creator authority grant is missing tool-surface provenance");
  }
  let consumed: ReturnType<typeof consumeCronCreatorAuthorityGrant> | undefined;
  return {
    captureRuntimeAuthority() {
      consumed = consumeCronCreatorAuthorityGrant(grant);
      return consumed.authority;
    },
    assertCurrent() {
      consumed?.assertCurrent();
    },
  };
}

export function resolveCronStreamExecPolicy(
  client: GatewayClient | null,
  required: boolean,
): CronStreamExecPolicy | undefined {
  const identity = client?.internal?.agentRuntimeIdentity;
  if (!identity || !required) {
    return undefined;
  }
  const execPolicy = getCronManagementAuthority(identity)
    ? getCronManagementStreamExecPolicy(identity)
    : identity.cronCreatorAuthorityGrant
      ? resolveCronCreatorStreamExecPolicy(identity.cronCreatorAuthorityGrant)
      : undefined;
  if (!execPolicy) {
    throw new TypeError(CRON_STREAM_EXEC_AUTHORITY_ERROR);
  }
  return execPolicy;
}

export function resolveCronMutationCommitGuard(
  request: Pick<
    GatewayRequestHandlerOptions,
    | "req"
    | "client"
    | "context"
    | "signal"
    | "sessionMutationCommitGuard"
    | "hasCurrentClientAuthority"
  >,
  jobScope?: {
    callerScope: CronCallerScope | undefined;
    jobId: string;
    allowCurrentJob?: boolean;
    allowPersonalEdit?: boolean;
    acceptingOwner?: string;
    expectedConfigRevision?: string;
  },
  options?: {
    assertCurrent?: () => void;
    modelJobPolicy?: { config: OpenClawConfig; jobId: string; patch?: CronJobPatch };
  },
): () => void {
  const { client, context } = request;
  const authority = readGatewayRequestMutationAuthority(request);
  const identity = client?.internal?.agentRuntimeIdentity;
  const manageAll = identity ? getCronManagementAuthority(identity) : undefined;
  const creatorGrant = identity?.cronCreatorAuthorityGrant;
  const requesterGrant =
    creatorGrant &&
    identity &&
    resolveCronCreatorAuthorityGrantProvenance(creatorGrant, identity.operationalRunInstance.runId)
      ?.capturesRuntimeAuthority === false
      ? creatorGrant
      : undefined;
  let consumedRequester: ReturnType<typeof consumeCronCreatorAuthorityGrant> | undefined;
  return () => {
    authority.assertCurrent();
    options?.assertCurrent?.();
    manageAll?.();
    if (jobScope) {
      const job = context.cron.getJob(jobScope.jobId);
      if (!job) {
        throw new TypeError("Automation no longer exists.");
      }
      assertHumanCronJobAccess(client, job, jobScope.acceptingOwner);
      if (options?.modelJobPolicy) {
        assertHumanCronExecutionAccess(client, job, options.modelJobPolicy.patch);
      }
    }
    if (identity && options?.modelJobPolicy) {
      const { config, jobId, patch } = options.modelJobPolicy;
      const job = context.cron.getJob(jobId);
      if (!job) {
        throw new TypeError(`unknown cron job id: ${jobId}`);
      }
      assertCronModelJobAllowed(client, config, job, patch);
    }
    // The capability can expire, or the same id can acquire another owner while
    // this request waits for the cron lock. Re-read both at the commit owner.
    if (jobScope?.callerScope) {
      const callerScope = jobScope.callerScope.personalProfileId
        ? jobScope.callerScope
        : readCronCallerScope(client);
      const job = context.cron.getJob(jobScope.jobId);
      if (
        !callerScope ||
        !job ||
        (jobScope.expectedConfigRevision !== undefined &&
          resolveCronJobConfigRevision(job) !== jobScope.expectedConfigRevision) ||
        (!(jobScope.allowPersonalEdit && cronPersonalJobMatches(job, jobScope.callerScope)) &&
          !cronJobMatchesCallerScope({
            job,
            callerScope,
            defaultAgentId: context.cron.getDefaultAgentId(),
            allowCurrentJob: jobScope.allowCurrentJob,
          }))
      ) {
        throw new TypeError(`unknown cron job id: ${jobScope.jobId}`);
      }
    }
    if (requesterGrant) {
      if (consumedRequester) {
        consumedRequester.assertCurrent();
      } else {
        consumedRequester = consumeCronCreatorAuthorityGrant(requesterGrant);
      }
    }
  };
}

export type CronCallerScope = {
  kind: "agentTool";
  /** Attribution from the existing live creator grant, not management entitlement. */
  creatorProfileId?: string;
  personalProfileId?: string;
  personalEditsOnly?: true;
  /** Admission restricted this call to the current human reminders. */
  personalReminder?: true;
  personalReminderOrigin?: import("../cron-creator-authority-grant.js").PersonalReminderOrigin;
  agentId: string;
  sessionKey?: string;
  accountId: string;
  currentJobId?: string;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  /** Restrict-only exec policy carried by the signed creator-turn identity. */
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
  cronCreatorAuthorityGrant?: CronCreatorAuthorityGrant;
  manageAll?: () => void;
};

export function readCronCallerScope(
  client: GatewayClient | null | undefined,
): CronCallerScope | undefined {
  const identity = client?.internal?.agentRuntimeIdentity;
  if (!identity?.agentId) {
    return undefined;
  }
  const cronSelfManagementContext = identity.cronSelfManagementContext;
  const currentJobId =
    cronSelfManagementContext && Date.now() < cronSelfManagementContext.expiresAtMs
      ? cronSelfManagementContext.jobId.trim() || undefined
      : undefined;
  const sourceChannel = identity.turnSourceChannel?.trim().toLowerCase();
  const manageAll = getCronManagementAuthority(identity);
  const fallbackCallerOrigin = sourceChannel
    ? ({ kind: "external", channel: sourceChannel } as const)
    : identity.turnSourceLocal === true
      ? ({ kind: "local" } as const)
      : ({ kind: "unknown" } as const);
  const grantProvenance = identity.cronCreatorAuthorityGrant
    ? resolveCronCreatorAuthorityGrantProvenance(
        identity.cronCreatorAuthorityGrant,
        identity.operationalRunInstance.runId,
      )
    : undefined;
  const requester = manageAll
    ? getCronManagementChannelRequester(identity)
    : grantProvenance?.channelRequester;
  const authenticatedCallerOrigin = manageAll
    ? getCronManagementCallerOrigin(identity)
    : grantProvenance?.callerOrigin;
  const callerOrigin = authenticatedCallerOrigin ?? fallbackCallerOrigin;
  const channelRequester =
    requester &&
    requester.channel === sourceChannel &&
    requester.accountId === normalizeAccountId(identity.turnSourceAccountId)
      ? requester
      : undefined;
  const surfaceProvenance: CronToolsAllowProvenance | undefined =
    identity.cronToolsAllowCapture === "final-executable-surface"
      ? { version: 1, source: "final-executable-surface", callerOrigin }
      : undefined;
  const authenticatedRequesterProvenance = authenticatedCallerOrigin
    ? ({
        version: 1,
        source: "authenticated-requester",
        callerOrigin: authenticatedCallerOrigin,
        ...(channelRequester ? { channelRequester } : {}),
      } satisfies CronToolsAllowProvenance)
    : channelRequester
      ? ({
          version: 1,
          source: "authenticated-requester",
          channelRequester,
        } satisfies CronToolsAllowProvenance)
      : undefined;
  const toolsAllowProvenance = surfaceProvenance
    ? {
        ...surfaceProvenance,
        ...(channelRequester ? { channelRequester } : {}),
      }
    : authenticatedRequesterProvenance;
  return {
    kind: "agentTool",
    ...(grantProvenance?.personalProfileId
      ? { personalProfileId: grantProvenance.personalProfileId }
      : {}),
    ...(grantProvenance?.personalEditsOnly ||
    client?.internal?.operatorRunAuthority?.participationCeiling
      ? { personalEditsOnly: true }
      : {}),
    ...(grantProvenance?.creatorProfileId
      ? { creatorProfileId: grantProvenance.creatorProfileId }
      : {}),
    ...(grantProvenance?.personalReminder
      ? {
          personalReminder: true as const,
          personalReminderOrigin: grantProvenance.personalReminder,
        }
      : {}),
    agentId: normalizeAgentId(grantProvenance?.personalReminder?.agentId ?? identity.agentId),
    sessionKey:
      grantProvenance?.personalReminder?.sessionKey ?? (identity.sessionKey?.trim() || undefined),
    accountId: normalizeAccountId(
      grantProvenance?.personalReminder?.accountId ?? identity.turnSourceAccountId,
    ),
    currentJobId,
    manageAll: grantProvenance?.personalReminder ? undefined : manageAll,
    ...(toolsAllowProvenance ? { toolsAllowProvenance } : {}),
    ...(surfaceProvenance && identity.cronExecToolTarget?.host === "gateway"
      ? {
          toolsAllowExecTarget: {
            version: 1 as const,
            ...identity.cronExecToolTarget,
          },
        }
      : {}),
    ...(identity.cronCreatorAuthorityGrant
      ? { cronCreatorAuthorityGrant: identity.cronCreatorAuthorityGrant }
      : {}),
  };
}

/** Management access can reauthorize origin, but cannot lend another account native identity. */
export function resolveCronRequesterProvenanceForJob(
  job: Pick<CronStoredJob, "owner" | "scheduledToolPolicy" | "payload" | "toolsAllowProvenance">,
  callerScope: CronCallerScope | undefined,
): CronToolsAllowProvenance | undefined {
  // Management preserves an existing operator job; it does not adopt the
  // admin chat as its requester. Use admission, not the trusted-policy label:
  // legacy operator jobs may lack that label, and requester jobs may carry it.
  if (callerScope?.manageAll && resolveCronRunAdmissionSource(job) === "operator-schedule") {
    return undefined;
  }
  const provenance = callerScope?.toolsAllowProvenance;
  if (
    callerScope?.personalProfileId &&
    !callerScope.manageAll &&
    job.scheduledToolPolicy?.mode === "account" &&
    (job.owner?.sessionKey !== callerScope.sessionKey ||
      normalizeAccountId(job.owner?.accountId) !== callerScope.accountId)
  ) {
    // An edit from a different chat does not make that chat the native owner of the job's tools.
    const callerOrigin = job.toolsAllowProvenance?.callerOrigin;
    if (!callerOrigin) {
      return undefined;
    }
    const requester = provenance?.channelRequester;
    return {
      version: 1,
      source: provenance?.source ?? "authenticated-requester",
      callerOrigin,
      ...(callerOrigin.kind === "external" &&
      requester?.channel === callerOrigin.channel &&
      requester.accountId === job.owner?.accountId
        ? { channelRequester: requester }
        : {}),
    };
  }
  if (!provenance?.channelRequester) {
    return provenance;
  }
  if (
    job.owner?.sessionKey === callerScope?.sessionKey &&
    normalizeAccountId(job.owner?.accountId) === callerScope?.accountId
  ) {
    return provenance;
  }
  if (provenance.source === "final-executable-surface") {
    const { channelRequester: _requester, ...surfaceProvenance } = provenance;
    return surfaceProvenance;
  }
  return provenance.callerOrigin
    ? { version: 1, source: "authenticated-requester", callerOrigin: provenance.callerOrigin }
    : undefined;
}

/** Converts the authenticated gateway caller into server-only scheduled authority provenance. */
export function resolveCronScheduledToolPolicyForCaller(
  callerScope: CronCallerScope | undefined,
): CronScheduledToolPolicy {
  if (!callerScope) {
    return createTrustedCronScheduledToolPolicy();
  }
  const policy = callerScope.sessionKey
    ? createAccountCronScheduledToolPolicy({
        ownerSessionKey: callerScope.sessionKey,
        ownerAccountId: callerScope.accountId,
      })
    : undefined;
  if (!policy) {
    // An agent-runtime caller cannot be promoted to operator authority merely
    // because its signed runtime envelope omitted a session identity.
    throw new TypeError("agent-runtime cron mutations require an authenticated session identity");
  }
  return policy;
}
function parseAgentIdFromSessionRef(
  value: string | undefined | null,
  fallbackAgentId?: string,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? (parseAgentSessionKey(trimmed)?.agentId ?? fallbackAgentId) : undefined;
}

export function resolveCronJobOwnerAgentId(job: Pick<CronJob, "owner">): string | undefined {
  const ownerAgentId =
    job.owner?.agentId?.trim() || parseAgentIdFromSessionRef(job.owner?.sessionKey);
  return ownerAgentId ? normalizeAgentId(ownerAgentId) : undefined;
}

function isOperatorCommandCronJob(job: CronJob): boolean {
  return (
    job.payload.kind === "command" ||
    job.schedule.kind === "on-exit" ||
    (job.schedule.kind === "stream" && job.scheduledToolPolicy?.mode !== "account")
  );
}

/**
 * Whether the caller is a trusted job's recorded owner conversation. Visibility accepts owner
 * records written before account stamping; changing what runs needs the proven account.
 */
export function cronTrustedJobOwnedByCaller(
  job: Pick<CronJob, "owner">,
  callerScope: Pick<CronCallerScope, "sessionKey" | "accountId">,
  options: { requireAccount?: boolean } = {},
): boolean {
  const sessionKey = callerScope.sessionKey?.trim();
  const ownerAccountId = job.owner?.accountId;
  return (
    Boolean(sessionKey) &&
    job.owner?.sessionKey?.trim() === sessionKey &&
    (ownerAccountId
      ? normalizeAccountId(ownerAccountId) === callerScope.accountId
      : !options.requireAccount)
  );
}

/** Whether the caller holds a live scheduled-run claim (signed, short-lived) for this job. */
export function cronCallerRunsJob(
  job: CronJob,
  callerScope: Pick<CronCallerScope, "agentId" | "currentJobId"> | undefined,
  defaultAgentId?: string,
): boolean {
  return (
    callerScope?.currentJobId === job.id &&
    tryResolveCronJobEffectiveAgentId(job, defaultAgentId) === callerScope.agentId
  );
}

/** Personal management is for job definitions, not permission to run another job or claim its scratch. */
export function cronPersonalJobMatches(job: CronStoredJob, scope?: CronCallerScope): boolean {
  const profileId = scope?.personalProfileId;
  return Boolean(
    profileId &&
    !scope?.currentJobId &&
    !isOperatorCommandCronJob(job) &&
    (job.ownerProfileId === profileId || sessionCreatorProfileId(job.createdActor) === profileId),
  );
}

function usesOnlyPersonalJobs(scope: CronCallerScope) {
  return (
    scope.personalEditsOnly || (scope.personalProfileId && isSubagentSessionKey(scope.sessionKey))
  );
}

export function cronJobMatchesCallerScope(params: {
  job: CronJob & Partial<Pick<CronStoredJob, "createdActor">>;
  callerScope: CronCallerScope | undefined;
  defaultAgentId?: string;
  allowCurrentJob?: boolean;
}): boolean {
  if (!params.callerScope) {
    return true;
  }
  if (params.callerScope.manageAll && !params.callerScope.personalReminder) {
    params.callerScope.manageAll();
    return true;
  }
  // Shared topics have one session but many humans. Require the durable human owner
  // and the exact originating session/account before any legacy visibility fallback.
  if (params.callerScope.personalReminder) {
    const profileId = params.callerScope.creatorProfileId;
    if (
      !profileId ||
      params.job.ownerProfileId !== profileId ||
      params.job.createdActor?.type !== "human" ||
      params.job.createdActor.source !== "profile" ||
      params.job.createdActor.id !== profileId ||
      !params.callerScope.sessionKey ||
      params.job.owner?.sessionKey !== params.callerScope.sessionKey ||
      !params.job.owner?.accountId ||
      normalizeAccountId(params.job.owner?.accountId) !== params.callerScope.accountId ||
      (params.job.delivery?.mode !== "announce" && params.job.delivery?.mode !== "none") ||
      params.job.delivery.channel !== "telegram" ||
      params.job.delivery.to !== params.callerScope.personalReminderOrigin?.to ||
      String(params.job.delivery.threadId ?? "") !==
        String(params.callerScope.personalReminderOrigin?.threadId ?? "") ||
      normalizeAccountId(params.job.delivery.accountId) !== params.callerScope.accountId ||
      params.job.scheduledToolPolicy?.mode !== "account"
    ) {
      return false;
    }
  }
  // Command cron is an operator-admin automation surface, not a model-visible
  // agent tool capability. Hide it before owner/routing fallback can expose
  // payload env, watched commands, or manual force-run controls.
  if (isOperatorCommandCronJob(params.job)) {
    return false;
  }
  const effectiveAgentId = tryResolveCronJobEffectiveAgentId(params.job, params.defaultAgentId);
  const policy = params.job.scheduledToolPolicy;
  // A signed scheduled-run claim restores only the cron tool's historical
  // current-job surface. Its delivery account need not be its creator account.
  // Callers must opt in per read/self-remove/self-scratch operation.
  if (
    params.allowCurrentJob === true &&
    cronCallerRunsJob(params.job, params.callerScope, params.defaultAgentId)
  ) {
    return true;
  }
  // Neither a participant nor a personal task can fall back to the shared conversation’s jobs.
  if (usesOnlyPersonalJobs(params.callerScope)) {
    return false;
  }
  // Account jobs retain the exact creator session's scheduled authority. Trusted jobs stay
  // visible to their recorded owner conversation; edits that change what runs narrow them.
  if (
    policy &&
    (policy.mode === "trusted"
      ? !cronTrustedJobOwnedByCaller(params.job, params.callerScope)
      : params.callerScope.sessionKey?.trim() !== policy.ownerSessionKey ||
        params.job.owner?.sessionKey?.trim() !== policy.ownerSessionKey ||
        params.callerScope.accountId !== normalizeAccountId(policy.ownerAccountId))
  ) {
    return false;
  }
  const ownerAccountId = params.job.owner?.accountId;
  // Operator-created records may name an account without an owner agent; account ownership is
  // therefore an independent boundary, not a refinement of ownerAgentId.
  if (ownerAccountId && normalizeAccountId(ownerAccountId) !== params.callerScope.accountId) {
    return false;
  }
  // Declarative jobs retain their stamped owner when an operator retargets execution.
  // Ownerless jobs predate attribution, so keep their routing-based visibility.
  const ownerAgentId = resolveCronJobOwnerAgentId(params.job);
  if (ownerAgentId) {
    return ownerAgentId === params.callerScope.agentId;
  }
  if (effectiveAgentId !== params.callerScope.agentId) {
    return false;
  }
  return cronPatchSessionRefsMatchCaller(params.job, params.callerScope);
}

export function cronJobMatchesDeclarationScope(params: {
  job: CronStoredJob;
  input: CronJobCreate;
  callerScope: CronCallerScope | undefined;
  creatorProfileId?: string;
  defaultAgentId?: string;
}): boolean {
  // A participant's declaration shares the chat and account, not another human's key space.
  if (
    gatewayOperatorSnapshot(params.job.operatorSource?.source)?.participationCeiling &&
    (!params.creatorProfileId || params.job.ownerProfileId !== params.creatorProfileId)
  ) {
    return false;
  }
  if (params.callerScope) {
    if (usesOnlyPersonalJobs(params.callerScope)) {
      return (
        params.job.scheduledToolPolicy?.mode !== "trusted" &&
        (!params.job.ownerProfileId ||
          params.job.ownerProfileId === params.callerScope.personalProfileId) &&
        cronPersonalJobMatches(params.job, params.callerScope) &&
        cronTrustedJobOwnedByCaller(params.job, params.callerScope, { requireAccount: true })
      );
    }
    // Owner visibility of trusted jobs is for lifecycle and narrowing updates; a declaration
    // replaces the whole definition, so it never converges onto operator authority.
    return (
      (Boolean(params.callerScope.manageAll) ||
        params.job.scheduledToolPolicy?.mode !== "trusted") &&
      cronJobMatchesCallerScope(params)
    );
  }

  // Declarative convergence preserves the matched job's owner, so account identity must be part
  // of selection or a same-key declaration can mutate another account's authority envelope.
  if (
    normalizeAccountId(params.job.owner?.accountId) !==
    normalizeAccountId(params.input.owner?.accountId)
  ) {
    return false;
  }
  const inputOwnerSessionKey = params.input.owner?.sessionKey;
  const inputOwnerAgentId = resolveCronJobOwnerAgentId(params.input);
  if (inputOwnerSessionKey && !inputOwnerAgentId) {
    return params.job.owner?.sessionKey === inputOwnerSessionKey;
  }
  const inputAgentId =
    inputOwnerAgentId ?? resolveCronJobEffectiveAgentId(params.input, params.defaultAgentId);
  const jobAgentId =
    resolveCronJobOwnerAgentId(params.job) ??
    tryResolveCronJobEffectiveAgentId(params.job, params.defaultAgentId);
  return jobAgentId === inputAgentId;
}

export function cronCreateMatchesCallerScope(params: {
  job: CronJobCreate;
  callerScope: CronCallerScope | undefined;
  defaultAgentId?: string;
}): boolean {
  if (!params.callerScope) {
    return true;
  }
  const effectiveAgentId = resolveCronJobEffectiveAgentId(params.job, params.defaultAgentId);
  if (effectiveAgentId !== params.callerScope.agentId) {
    return false;
  }
  return cronPatchSessionRefsMatchCaller(params.job, params.callerScope);
}

export function applyCronCreateCallerScopeDefault(
  job: CronJobCreate,
  callerScope: CronCallerScope | undefined,
): CronJobCreate {
  if (!callerScope) {
    return job;
  }
  return {
    ...job,
    agentId: job.agentId?.trim() ? job.agentId : callerScope.agentId,
    owner: {
      agentId: callerScope.agentId,
      ...(callerScope.sessionKey ? { sessionKey: callerScope.sessionKey } : {}),
      accountId: callerScope.accountId,
    },
  };
}

export function cronPatchSessionRefsMatchCaller(
  patch: CronJobPatch,
  callerScope: CronCallerScope | undefined,
): boolean {
  if (!callerScope || callerScope.manageAll) {
    callerScope?.manageAll?.();
    return true;
  }
  const target = patch.sessionTarget?.trim();
  return [patch.sessionKey, target?.startsWith("session:") ? target.slice(8) : undefined].every(
    (ref) => {
      const agentId = parseAgentIdFromSessionRef(ref, callerScope.agentId);
      return !agentId || normalizeAgentId(agentId) === callerScope.agentId;
    },
  );
}
