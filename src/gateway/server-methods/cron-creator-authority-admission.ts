import { hasCaseAutomationAuthority } from "../../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import {
  createCronCreatorAuthorityCapability,
  readPersonalCronGrant,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import {
  consumeRequesterCronAuthorityAdmission,
  revokeRequesterCronAuthority,
} from "../../agents/subagents/requester-cron-authority.js";
import { resolvePersonalCronProfileId } from "../../cron/personal-management.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { revokeCronCreatorAuthorityRunScope } from "../cron-creator-authority-grant.js";
import type { CronCreatorAuthorityCapability } from "../cron-creator-authority-grant.types.js";
import type { AgentRunRequest } from "./agent-request-types.js";
import type {
  ChatSendExternalAdmissionParams,
  ChatSendExternalAuthorityAdmission,
} from "./chat-send-external-authority-contract.js";
import type { GatewayClient } from "./shared-types.js";

export type GatewayCronCreatorAuthorityAdmission = Readonly<{
  runId: string;
  callerOrigin: { kind: "local" } | { kind: "unknown" };
  managementEntitlement?: CronCreatorAuthorityCapability["managementEntitlement"];
  personalProfileId?: string;
  personalEditsOnly?: true;
  /** Create under the caller’s existing restrictions, without fresh host authority. */
  callerScopedCreation?: true;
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

function resolveDirectOperatorAuthority(
  params: DirectOperatorAuthorityParams,
  callerScopedOnly = false,
): GatewayCronCreatorAuthorityAdmission | undefined {
  const authority = params.operatorAuthority;
  if (
    !authority ||
    !params.resolvedSessionKey?.trim() ||
    !params.runId.trim() ||
    params.disallowed
  ) {
    return undefined;
  }
  const caseOnly = hasCaseAutomationAuthority(authority, params.resolvedSessionKey);
  const direct = isDirectGatewayUserClient(params.client) && !authority.roleSessionKey;
  if ((authority.roleSessionKey && !caseOnly) || (!caseOnly && !direct && !params.child)) {
    return undefined;
  }
  const requesterProfileId = caseOnly ? undefined : resolvePersonalCronProfileId(authority);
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
  if (direct && !params.child) {
    revokeRequesterCronAuthority(params.resolvedSessionKey);
  }
  const automations = authority.grant.automations;
  const personalTask = personalProfileId && isSubagentSessionKey(params.resolvedSessionKey);
  const manage =
    !personalOnly &&
    !callerScopedOnly &&
    !caseOnly &&
    !params.spawnedBy &&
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

export function resolveGatewayCronCreatorAuthorityAdmission(params: {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  runId: string;
  resolvedSessionKey?: string;
  sessionId?: string;
  spawnedBy?: string;
  client?: GatewayClient | null;
  request: AgentRunRequest;
  inputProvenance?: InputProvenance;
  isOneShotModelRun: boolean;
}): GatewayCronCreatorAuthorityAdmission | undefined {
  const request = params.request;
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
  if (
    params.inputProvenance?.kind === "inter_session" &&
    (params.inputProvenance.sourceTool === "subagent_settle" ||
      params.inputProvenance.sourceTool === "subagent_announce")
  ) {
    return undefined;
  }
  return resolveDirectOperatorAuthority({
    ...params,
    child: request.lane === "subagent" ? true : undefined,
    disallowed:
      params.isOneShotModelRun || request.modelRun === true || request.swarmCollector === true,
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

export function resolveGatewayChatCronCreatorAuthorityAdmission(
  params: ChatSendExternalAdmissionParams,
  template = false,
) {
  const restricted =
    params.isIncognitoEntry ||
    isIncognitoSessionKey(params.sessionKey) ||
    params.hasRestoredCronContinuation;
  const source = params.operatorAuthority;
  if (
    params.turnKind !== "main" ||
    (template &&
      (restricted ||
        params.hasExplicitOrigin ||
        source?.grant.automations !== "manage" ||
        source.participationCeiling ||
        source.roleSessionKey))
  ) {
    return undefined;
  }
  return resolveDirectOperatorAuthority(
    {
      ...params,
      resolvedSessionKey: params.sessionKey,
      personalEditsOnly: restricted,
      disallowed: false,
    },
    !template && Boolean(params.spawnedBy || params.hasExplicitOrigin || params.isSystemGenerated),
  );
}

export function chatCronAdmission(
  template: boolean,
  allowsDashboardReads: ChatSendExternalAuthorityAdmission["allowsDashboardReads"] = () => false,
): ChatSendExternalAuthorityAdmission {
  return {
    allowsDashboardReads,
    run: runWithCronCreatorAuthorityCapability,
    resolve(params) {
      const a = resolveGatewayChatCronCreatorAuthorityAdmission(params, template);
      return (
        a &&
        createCronCreatorAuthorityCapability(
          a.runId,
          a.callerOrigin,
          a.managementEntitlement,
          a.isCurrent,
          undefined,
          a.callerScopedCreation,
          a,
        )
      );
    },
  };
}
