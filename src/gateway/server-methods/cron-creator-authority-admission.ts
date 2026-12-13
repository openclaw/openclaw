import type {
  AdmittedRunOperatorAuthority,
  TurnGrant,
} from "../../agents/admitted-run-operator-authority.types.js";
import {
  createCronCreatorAuthorityCapability,
  isPersonalReminderDelegation,
  readPersonalCronGrant,
} from "../../agents/cron-creator-authority-context.js";
import { requesterCreatorProfileId } from "../../agents/requester-origin.js";
import {
  consumeRequesterCronAuthorityAdmission,
  revokeRequesterCronAuthority,
} from "../../agents/subagents/requester-cron-authority.js";
import { resolvePersonalCronProfileId } from "../../cron/personal-management.js";
import type { CronScheduledToolCallerOrigin } from "../../cron/scheduled-tool-policy.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { revokeCronCreatorAuthorityRunScope } from "../cron-creator-authority-grant.js";
import type { CronCreatorAuthorityCapability } from "../cron-creator-authority-grant.types.js";
import type { AgentRunRequest } from "./agent-request-types.js";
import type { GatewayClient } from "./shared-types.js";

export type GatewayCronCreatorAuthorityAdmission = Readonly<{
  runId: string;
  callerOrigin: CronScheduledToolCallerOrigin;
  managementEntitlement?: CronCreatorAuthorityCapability["managementEntitlement"];
  personalProfileId?: string;
  personalEditsOnly?: true;
  /** Create under the caller’s existing restrictions, without fresh host authority. */
  callerScopedCreation?: true;
  personalReminder?: CronCreatorAuthorityCapability["personalReminder"];
  isCurrent?: () => boolean;
  bindRunScope?: (scope: CronCreatorAuthorityCapability) => void;
  /** Exact requester scope already bound before Gateway acceptance. */
  boundRunScope?: CronCreatorAuthorityCapability;
  /** Retires accepted continuation custody even when dispatch never starts. */
  release?: () => void;
}>;

type DirectOperatorAuthorityParams = {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  runId: string;
  resolvedSessionKey?: string;
  spawnedBy?: string;
  client?: GatewayClient | null;
  inputProvenance?: InputProvenance;
  grant?: TurnGrant;
  child?: true;
  personalEditsOnly?: boolean;
  disallowed: boolean;
};

/** Classifies a direct operator connection without granting any capability. */
export function isDirectGatewayUserClient(client: GatewayClient | null | undefined): boolean {
  const internal = client?.internal;
  return (
    client != null &&
    internal?.syntheticClient !== true &&
    internal?.senderAttribution === undefined &&
    internal?.approvalRuntime !== true &&
    internal?.agentRuntimeIdentity === undefined &&
    internal?.pluginRuntimeOwnerId === undefined &&
    internal?.agentRunTracking === undefined &&
    internal?.pluginSubagentRequester === undefined &&
    internal?.runtimePluginToolGrant === undefined &&
    internal?.delegatedToolPolicyHandoffId === undefined
  );
}

function isDirectGatewayUserTurn(params: DirectOperatorAuthorityParams): boolean {
  return (
    params.runId.trim().length > 0 &&
    isDirectGatewayUserClient(params.client) &&
    Boolean(params.resolvedSessionKey?.trim()) &&
    !params.spawnedBy?.trim() &&
    params.inputProvenance === undefined &&
    !params.disallowed
  );
}

function resolveDirectOperatorAuthority(
  params: DirectOperatorAuthorityParams,
  callerScopedOnly = false,
): GatewayCronCreatorAuthorityAdmission | undefined {
  const requesterProfileId = resolvePersonalCronProfileId(params.operatorAuthority);
  // A child inherits only the personal grant of the run that actually spawned it.
  const parentRunId = params.client?.internal?.agentRuntimeIdentity?.operationalRunInstance.runId;
  const parent = params.child && parentRunId ? readPersonalCronGrant(parentRunId) : undefined;
  const personalProfileId =
    !params.child || parent?.profileId === requesterProfileId ? requesterProfileId : undefined;
  const ceiling = params.operatorAuthority?.participationCeiling;
  const withoutCreation =
    params.personalEditsOnly ||
    isIncognitoSessionKey(params.resolvedSessionKey) ||
    ceiling?.personalAutomationEdits;
  const personalOnly = withoutCreation || Boolean(ceiling || parent?.editsOnly);
  if (personalOnly && !personalProfileId) {
    return undefined;
  }
  const isDirectTurn = isDirectGatewayUserTurn(params);
  const personalFollowup =
    !isDirectTurn &&
    Boolean(
      personalProfileId &&
      params.spawnedBy &&
      isDirectGatewayUserTurn({ ...params, spawnedBy: undefined }),
    );
  if ((isDirectTurn || personalFollowup) && params.resolvedSessionKey) {
    // A new user admission replaces pending task authority, including for a non-admin caller.
    revokeRequesterCronAuthority(params.resolvedSessionKey);
  }
  const automations =
    ((isDirectTurn || personalFollowup || params.child) && params.grant?.automations) || "none";
  const personalTask = personalProfileId && isSubagentSessionKey(params.resolvedSessionKey);
  const manage =
    !personalOnly &&
    !callerScopedOnly &&
    !personalFollowup &&
    !personalTask &&
    automations === "manage";
  // Local-host provenance is recorded on the jobs this turn creates; it grants nothing more.
  const local = manage && !params.child && params.client?.internal?.isLocalClient === true;
  const create =
    !withoutCreation && !local && (!params.child || !personalOnly || parent?.callerScopedCreation);
  return automations !== "none"
    ? Object.freeze({
        runId: params.runId.trim(),
        callerOrigin: local ? { kind: "local" as const } : { kind: "unknown" as const },
        ...(manage ? { managementEntitlement: { source: "operator" as const } } : {}),
        ...(personalOnly ? { personalEditsOnly: true as const } : {}),
        ...(create ? { callerScopedCreation: true as const } : {}),
        ...(personalProfileId ? { personalProfileId } : {}),
      })
    : undefined;
}

/** The turn's admitted grant decides its automations; this only checks the turn's shape. */
export function resolveGatewayCronCreatorAuthorityAdmission(params: {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  runId: string;
  resolvedSessionKey?: string;
  sessionId?: string;
  spawnedBy?: string;
  client?: GatewayClient | null;
  request: AgentRunRequest;
  inputProvenance?: InputProvenance;
  grant?: TurnGrant;
  hasRestoredCronContinuation?: boolean;
  isOneShotModelRun: boolean;
}): GatewayCronCreatorAuthorityAdmission | undefined {
  const request = params.request;
  const caller = params.client?.internal?.agentToolCaller;
  const delegated = caller?.personalReminder;
  if (
    params.client?.internal?.syntheticClient === true &&
    params.client.internal.agentRunTracking === "native_subagent" &&
    request.lane === "subagent" &&
    !params.hasRestoredCronContinuation &&
    !params.isOneShotModelRun &&
    isPersonalReminderDelegation(delegated) &&
    caller?.requesterOrigin?.sessionKey === delegated.origin.sessionKey &&
    requesterCreatorProfileId(caller.requesterOrigin) === delegated.origin.profileId &&
    delegated.isCurrent()
  ) {
    // Admission transfers an independently retained human source; the parent
    // run's ordinary settlement must not retire the accepted child's authority.
    const childSource = delegated.claim();
    if (!childSource) {
      return undefined;
    }
    return Object.freeze({
      runId: params.runId,
      callerOrigin: { kind: "external" as const, channel: "telegram" },
      callerScopedCreation: true as const,
      personalReminder: delegated.origin,
      isCurrent: childSource.isCurrent,
      release: childSource.release,
    });
  }
  if (params.client?.internal?.syntheticClient === true && !params.isOneShotModelRun) {
    const continuation = consumeRequesterCronAuthorityAdmission({
      runId: params.runId,
      sessionKey: params.resolvedSessionKey,
      sessionId: params.sessionId,
      inputProvenance: params.inputProvenance,
    });
    if (continuation) {
      return continuation;
    }
  }
  if (request.lane === "subagent" && !params.isOneShotModelRun) {
    return resolveDirectOperatorAuthority({ ...params, disallowed: true, child: true });
  }
  return resolveDirectOperatorAuthority({
    ...params,
    disallowed:
      params.isOneShotModelRun ||
      request.modelRun === true ||
      request.acpTurnSource !== undefined ||
      request.internalRuntimeHandoffId !== undefined ||
      request.execApprovalFollowupExpectedSessionId !== undefined ||
      request.internalEvents !== undefined ||
      request.sessionEffects === "internal" ||
      request.suppressPromptPersistence === true ||
      request.swarmCollector === true,
  });
}

/** Owns requester run-scope transfer before acceptance and through undispatched cleanup. */
export function prepareGatewayCronCreatorAuthorityAdmission(
  params: Parameters<typeof resolveGatewayCronCreatorAuthorityAdmission>[0],
  signal: AbortSignal,
): GatewayCronCreatorAuthorityAdmission | undefined {
  const authority = resolveGatewayCronCreatorAuthorityAdmission(params);
  if (!authority?.bindRunScope) {
    // Direct human/operator admissions retain dispatch-time scope issuance.
    return authority;
  }
  let boundRunScope: CronCreatorAuthorityCapability | undefined;
  let released = false;
  const revokeBoundRunScope = () => {
    if (boundRunScope) {
      revokeCronCreatorAuthorityRunScope(boundRunScope);
    }
  };
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    signal.removeEventListener("abort", revokeBoundRunScope);
    try {
      revokeBoundRunScope();
    } finally {
      authority.release?.();
    }
  };
  try {
    boundRunScope = createCronCreatorAuthorityCapability(
      authority.runId,
      authority.callerOrigin,
      authority.managementEntitlement,
      authority.isCurrent,
      undefined,
      authority.callerScopedCreation,
      authority,
    );
    if (!boundRunScope) {
      throw new Error("Requester continuation run scope could not be created");
    }
    signal.addEventListener("abort", revokeBoundRunScope, { once: true });
    signal.throwIfAborted();
    authority.bindRunScope(boundRunScope);
    return { ...authority, boundRunScope, release };
  } catch (error) {
    release();
    throw error;
  }
}

type GatewayChatUserTurn = {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  isUncontrolledDashboardChild?: boolean;
  runId: string;
  resolvedSessionKey?: string;
  spawnedBy?: string;
  client?: GatewayClient | null;
  inputProvenance?: InputProvenance;
  grant?: TurnGrant;
  hasExplicitOrigin: boolean;
  hasRestoredCronContinuation: boolean;
  isIncognito: boolean;
  isSystemGenerated: boolean;
  turnKind: "btw" | "main";
  isDirectExternalUser: boolean;
};

function directChatUserSource(params: GatewayChatUserTurn): DirectOperatorAuthorityParams {
  // A completed spawn is history, not the sender of fresh Control UI input.
  const freshDashboardFollowup =
    params.isUncontrolledDashboardChild &&
    params.client?.internal?.authenticatedControlUi === true &&
    !params.isIncognito;
  return {
    ...params,
    spawnedBy: freshDashboardFollowup ? undefined : params.spawnedBy,
    disallowed:
      !params.isDirectExternalUser ||
      params.hasExplicitOrigin ||
      params.isSystemGenerated ||
      params.turnKind !== "main",
  };
}

/** Current external user input, independently of the permission being admitted. */
export function isDirectGatewayChatUserTurn(params: GatewayChatUserTurn): boolean {
  return (
    !params.hasRestoredCronContinuation && isDirectGatewayUserTurn(directChatUserSource(params))
  );
}

/** Mints the same authority for an admitted ordinary operator chat.send turn. */
export function resolveGatewayChatCronCreatorAuthorityAdmission(
  params: GatewayChatUserTurn,
): GatewayCronCreatorAuthorityAdmission | undefined {
  const source = directChatUserSource(params);
  return resolveDirectOperatorAuthority(
    {
      ...source,
      // A fresh human message is not the scheduled run whose history is in this chat.
      personalEditsOnly: params.isIncognito || params.hasRestoredCronContinuation,
    },
    // Restoring direct input never gives a handed-off chat global cron management.
    params.isUncontrolledDashboardChild === true,
  );
}

/** Template Add is an administrator action; its hidden continuation is not fresh user ingress. */
export function resolveGatewayTemplateSetupCronAuthorityAdmission(
  params: Omit<GatewayChatUserTurn, "isIncognito" | "isDirectExternalUser"> & {
    isIncognitoEntry: boolean;
  },
): GatewayCronCreatorAuthorityAdmission | undefined {
  if (
    params.inputProvenance?.kind !== "internal_system" ||
    params.inputProvenance.sourceTool !== "template_add_setup" ||
    params.grant?.automations !== "manage"
  ) {
    return undefined;
  }
  return resolveDirectOperatorAuthority({
    ...params,
    // Explicit owner-only internal route above, not authority inferred from provenance.
    inputProvenance: undefined,
    disallowed:
      params.isIncognitoEntry ||
      params.hasExplicitOrigin ||
      params.hasRestoredCronContinuation ||
      params.turnKind !== "main",
  });
}
