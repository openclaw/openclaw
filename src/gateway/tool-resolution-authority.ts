import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { readPersonalCronGrant } from "../agents/cron-creator-authority-context.js";
import { participationAllowsTool } from "../agents/participation-ceiling.js";
import {
  isInternalOwnerRequester,
  isOwnerWebChatTurn,
  resolveRequesterToolPolicies,
} from "../agents/requester-tool-policy.js";
import { pickSandboxToolPolicy } from "../agents/sandbox-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  readScheduledAutomationsSelfJobId,
  readScheduledOccurrenceAutomationsScope,
  readScheduledSenderBit,
  readScheduledToolOptions,
  readScheduledToolTargets,
} from "../cron/execution-context-registry.js";
import { readCronReport } from "../infra/agent-run-registry.automation.js";
import {
  DEFAULT_GATEWAY_HTTP_TOOL_DENY,
  resolveGatewayOwnerOnlyToolDenylist,
  resolveScheduledChildOwnerToolDenylist,
} from "../security/dangerous-tools.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";

export async function resolveGatewayRequesterToolPolicies(
  params: Pick<
    McpLoopbackRequestContext,
    | "conversationToolPolicy"
    | "requesterOrigin"
    | "toolPolicyCeilingOrigin"
    | "operatorProfileId"
    | "conversationId"
    | "chatType"
    | "spawnedBy"
    | "messageProvider"
    | "groupId"
    | "groupChannel"
    | "groupSpace"
    | "channelContext"
    | "senderName"
    | "senderUsername"
    | "senderE164"
    | "inputProvenance"
    | "trustedInternalHandoff"
    | "runId"
    | "sessionId"
    | "modelProvider"
    | "modelId"
    | "scheduledToolPolicy"
  > & {
    cfg: OpenClawConfig;
    senderIsOwner?: boolean;
  },
  options: {
    runtimePolicySessionKey: string;
    policyAgentId: string;
    embeddedRunPolicy: boolean;
    accountId?: string;
  },
) {
  const isOwnerInternalSession = options.embeddedRunPolicy && isInternalOwnerRequester(params);
  const policies = await withPreparedSessionCapabilityRead(() =>
    resolveRequesterToolPolicies({
      config: params.cfg,
      requesterOrigin: params.requesterOrigin,
      toolPolicyCeilingOrigin: params.toolPolicyCeilingOrigin,
      conversationId: params.conversationId,
      chatType: params.chatType,
      conversationPolicy: pickSandboxToolPolicy(params.conversationToolPolicy),
      sessionKey: options.runtimePolicySessionKey,
      subagentSessionKey: options.runtimePolicySessionKey,
      agentId: options.policyAgentId,
      spawnedBy: params.spawnedBy,
      messageProvider: params.messageProvider,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      accountId: options.accountId ?? null,
      senderId: params.channelContext?.sender?.id,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      runId: params.runId,
      sessionId: params.sessionId,
      modelProvider: params.modelProvider,
      modelId: params.modelId,
      senderPolicyMode: params.scheduledToolPolicy
        ? "never"
        : options.embeddedRunPolicy
          ? isOwnerInternalSession
            ? "never"
            : "always"
          : "when-sender-id",
      requesterIsOwner: isOwnerWebChatTurn(params),
      scheduledOwnerSender: params.scheduledToolPolicy?.ownerSender,
      groupPolicySessionKey: params.scheduledToolPolicy?.ownerSessionKey,
      requireConfiguredGroupAccount: params.scheduledToolPolicy?.mode === "account",
    }),
  );
  if (params.trustedInternalHandoff && policies.requesterPolicySource !== "completion-handoff") {
    throw new Error("CLI completion tool grant no longer matches its requester policy");
  }
  return policies;
}

export function captureGatewayToolResolutionAuthority(
  params: {
    admittedRunContext?: AdmittedRunContext;
    isGrantCurrent?: () => boolean;
    assertInvocationCurrent?: () => void;
  },
  assertPreparationCurrent?: () => void,
) {
  const assertRunCurrent = params.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(params.admittedRunContext)
    : undefined;
  const assertInvocationCurrent = () => {
    if (params.isGrantCurrent && !params.isGrantCurrent()) {
      throw new Error("Gateway tool invocation grant is no longer active");
    }
    params.assertInvocationCurrent?.();
    assertRunCurrent?.();
  };
  return {
    assertInvocationCurrent,
    prepareHostFileMutation: assertRunCurrent?.prepareSessionSourceStorageEffect,
    assertCurrent: () => {
      assertPreparationCurrent?.();
      assertInvocationCurrent();
    },
  };
}

export function resolveGatewaySenderAuthority(
  params: {
    senderIsOwner?: boolean;
    admittedRunContext?: AdmittedRunContext;
    cronRequesterGrantAvailable?: true;
    toolsAllow?: readonly string[];
  },
  surface: "http" | "loopback",
): { senderIsOwner?: boolean; scheduledTools: GatewayScheduledToolAccess } {
  const scheduled =
    surface === "loopback" ? readScheduledSenderBit(params.admittedRunContext) : undefined;
  const senderIsOwner = scheduled ? scheduled.senderIsOwner : params.senderIsOwner;
  return { senderIsOwner, scheduledTools: resolveGatewayScheduledToolAccess(params, surface) };
}

type GatewayScheduledToolAccess = Readonly<{
  toolOptions: ReturnType<typeof readScheduledToolOptions> & { cronSelfRemoveOnlyJobId?: string };
  ownerOnlyDeny: (
    senderIsOwner: boolean | undefined,
    sessionPortal: boolean,
    child?: { authority?: AdmittedRunOperatorAuthority },
  ) => string[];
}>;

function resolveGatewayScheduledToolAccess(
  params: {
    admittedRunContext?: AdmittedRunContext;
    cronRequesterGrantAvailable?: true;
    toolsAllow?: readonly string[];
  },
  surface: "http" | "loopback",
): GatewayScheduledToolAccess {
  const scope =
    surface === "loopback"
      ? readScheduledOccurrenceAutomationsScope(params.admittedRunContext)
      : undefined;
  const selfJobId = scope
    ? readScheduledAutomationsSelfJobId(scope)
    : surface === "loopback"
      ? readCronReport(params.admittedRunContext?.operationalRunInstance.runId)?.jobId
      : undefined;
  const automationsDenied = scope !== undefined && !selfJobId;
  const scheduledOwner =
    readScheduledToolTargets(params.admittedRunContext)?.verifiedJobOwner === true;
  const hasAutomationGrant = Boolean(
    selfJobId ||
    (surface === "loopback" &&
      scope === undefined &&
      (readPersonalCronGrant(params.admittedRunContext?.operationalRunInstance.runId) ||
        params.cronRequesterGrantAvailable === true)),
  );
  return {
    toolOptions: {
      ...readScheduledToolOptions(params.admittedRunContext, params.toolsAllow),
      ...(selfJobId ? { cronSelfRemoveOnlyJobId: selfJobId } : {}),
    },
    ownerOnlyDeny: (senderIsOwner, sessionPortal, child) => [
      ...(child && scheduledOwner
        ? resolveScheduledChildOwnerToolDenylist()
        : resolveGatewayOwnerOnlyToolDenylist(
            surface === "http" ? senderIsOwner === true : senderIsOwner,
            child?.authority,
          )
      ).filter(
        (name) =>
          name !== "sessions" &&
          !(
            child?.authority?.participationCeiling &&
            participationAllowsTool(child.authority.participationCeiling, name)
          ) &&
          (name !== "portal" || !sessionPortal) &&
          (name !== AUTOMATIONS_TOOL_NAME || !hasAutomationGrant),
      ),
      ...(automationsDenied ? [AUTOMATIONS_TOOL_NAME] : []),
    ],
  };
}

export function resolveDefaultGatewayHttpDeny(
  surface: "http" | "loopback",
  allow: readonly string[] | undefined,
): string[] {
  return surface === "http"
    ? DEFAULT_GATEWAY_HTTP_TOOL_DENY.filter(
        (name) =>
          !allow?.some(
            (allowed) => normalizeToolPolicyName(allowed) === normalizeToolPolicyName(name),
          ),
      )
    : [];
}
