import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { McpLoopbackRequestContext } from "../../gateway/mcp-grant-store.js";
import { isExactToolGrant, type ToolGrant } from "../../shared/tool-grant.js";
import { resolveGatewayMessageChannel } from "../../utils/message-channel.js";
import { isToolPolicyMessageProvider } from "../agent-tools.message-provider-policy.js";
import { cloneExecElevatedDefaults } from "../bash-tools.exec-types.js";
import {
  bindCronManagementToolConstruction,
  captureCronRequesterGrantIssuer,
} from "../cron-creator-authority-context.js";
import type { DelegationCapability } from "../delegation-capability.js";
import {
  buildHarnessHostRequester,
  readCurrentUserInputProvenance,
} from "../harness/host-requester.js";
import {
  captureImageRequesterCheck,
  imageCompletionSteeringOrigin,
} from "../image-completion-steering.js";
import { resolveLocalModelLeanPreserveToolNames } from "../local-model-lean.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import { SESSION_PERMISSION_BY_EXEC_MODE } from "../session-permission-exec-mode.js";
import { isSessionProjectMoveEligible } from "../session-project-guidance.js";
import { resolveStoredSessionPermissionPolicy } from "../tool-fs-policy.js";
import { collectExplicitAllowlist } from "../tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

const cliMcpDelegationCapability = Symbol("cliMcpDelegationCapability");

export function finalizeCliMcpGrant(
  context: McpLoopbackRequestContext | undefined,
  toolsAllow: string[] | undefined,
  nativeAuthorityPending: boolean,
  source: Pick<
    RunCliAgentParams,
    | "config"
    | "admittedRunContext"
    | "assertCurrent"
    | "messageActionTurnCapability"
    | "abortSignal"
    | "toolAuthorityFingerprint"
    | "replyOperation"
  > &
    Partial<Pick<RunCliAgentParams, "sessionId" | "sessionKey" | "inputProvenance">> = {},
) {
  if (!context) {
    return undefined;
  }
  const cronRequesterGrantIssuer = captureCronRequesterGrantIssuer(context.runId);
  const withCronManagementToolConstruction = bindCronManagementToolConstruction(context.runId);
  const { replyOperation } = source;
  const imageOrigin = source.sessionId
    ? imageCompletionSteeringOrigin({
        sessionId: source.sessionId,
        sessionKey: source.sessionKey,
        inputProvenance: source.inputProvenance,
      })
    : undefined;
  const personalToolParticipants = source.toolAuthorityFingerprint
    ? source.replyOperation?.personalToolParticipants
    : undefined;
  return {
    context: {
      ...context,
      ...(toolsAllow !== undefined ? { toolsAllow: [...toolsAllow] } : {}),
      ...(nativeAuthorityPending ? { nativeCronCreatorToolAllowlist: null } : {}),
    },
    ...(cronRequesterGrantIssuer ? { cronRequesterGrantIssuer } : {}),
    ...(withCronManagementToolConstruction ? { withCronManagementToolConstruction } : {}),
    admittedRunContext: source.admittedRunContext,
    toolPolicyConfig: source.config,
    messageActionTurnCapability: source.messageActionTurnCapability,
    abortSignal: source.abortSignal,
    assertCurrent: source.assertCurrent,
    ...(personalToolParticipants ? { personalToolParticipants } : {}),
    ...(replyOperation
      ? {
          captureImageRequesterCheck: () =>
            captureImageRequesterCheck(imageOrigin ?? context.requesterOrigin, replyOperation),
        }
      : {}),
  };
}

export function buildCliMcpDelegationCapabilityBinding(capability: DelegationCapability): object {
  return capability !== "full" ? { [cliMcpDelegationCapability]: capability } : {};
}

function readCliMcpDelegationCapability(run: object): DelegationCapability | undefined {
  if (!(cliMcpDelegationCapability in run)) {
    return undefined;
  }
  const capability = run[cliMcpDelegationCapability];
  return capability === "full" || capability === "report_only" || capability === "host_only"
    ? capability
    : undefined;
}

function buildCliMcpExecSession(
  sessionEntry: RunCliAgentParams["sessionEntry"],
  execOverrides: RunCliAgentParams["execOverrides"],
): McpLoopbackRequestContext["execSession"] {
  const permissionMode = sessionEntry?.permissionMode;
  const effectivePermissionMode =
    permissionMode && execOverrides?.mode
      ? SESSION_PERMISSION_BY_EXEC_MODE[execOverrides.mode]
      : permissionMode;
  const execSession = {
    sandbox: sessionEntry?.sandbox,
    sandboxMode: sessionEntry?.sandboxMode,
    createdActor: sessionEntry?.createdActor,
    execHost: normalizeOptionalString(sessionEntry?.execHost),
    execNode: normalizeOptionalString(sessionEntry?.execNode),
    ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
  };
  return Object.values(execSession).some(Boolean) ? execSession : undefined;
}

function buildCliMcpExecOverrides(
  execOverrides: RunCliAgentParams["execOverrides"],
): McpLoopbackRequestContext["execOverrides"] {
  if (!execOverrides) {
    return undefined;
  }
  const scopedOverrides = {
    ...(execOverrides.mode !== undefined ? { mode: execOverrides.mode } : {}),
    ...(execOverrides.host !== undefined ? { host: execOverrides.host } : {}),
    ...(execOverrides.security !== undefined ? { security: execOverrides.security } : {}),
    ...(execOverrides.ask !== undefined ? { ask: execOverrides.ask } : {}),
    ...(execOverrides.node !== undefined ? { node: execOverrides.node } : {}),
  };
  return Object.keys(scopedOverrides).length > 0 ? scopedOverrides : undefined;
}

function buildCliMcpChannelContext(
  channelContext: RunCliAgentParams["channelContext"],
  senderId?: string | null,
): McpLoopbackRequestContext["channelContext"] {
  const resolvedSenderId =
    normalizeOptionalString(senderId) ?? normalizeOptionalString(channelContext?.sender?.id);
  const chatId = normalizeOptionalString(channelContext?.chat?.id);
  if (!resolvedSenderId && !chatId) {
    return undefined;
  }
  return {
    ...(resolvedSenderId ? { sender: { id: resolvedSenderId } } : {}),
    ...(chatId ? { chat: { id: chatId } } : {}),
  };
}

export function buildCliMcpGrantContext(params: {
  run: RunCliAgentParams;
  config: OpenClawConfig;
  requireExplicitMessageTarget: boolean;
  agentId: string;
  runtimePolicyAgentId?: string;
  explicitToolsAllow?: ToolGrant;
  forceMessageTool?: boolean;
  modelProvider: string;
  modelId: string;
}): McpLoopbackRequestContext {
  const sessionKey = canonicalizeMainSessionAlias({
    cfg: params.config,
    agentId: params.agentId,
    sessionKey: params.run.sessionKey?.trim() || "main",
  });
  const requester = buildHarnessHostRequester(params.run);
  const runtimePolicySessionKey = normalizeOptionalString(params.run.runtimePolicySessionKey);
  const clientCaps = uniqueStrings(
    (params.run.clientCaps ?? []).map((cap) => cap.trim()).filter(Boolean),
  );
  const execSession = buildCliMcpExecSession(params.run.sessionEntry, params.run.execOverrides);
  const sessionPermissionPolicy = resolveStoredSessionPermissionPolicy(
    params.run.sessionEntry,
    params.run.workspaceDir,
  );
  const execOverrides = buildCliMcpExecOverrides(params.run.execOverrides);
  const bashElevated = params.run.bashElevated
    ? cloneExecElevatedDefaults(params.run.bashElevated)
    : undefined;
  const channelContext = buildCliMcpChannelContext(params.run.channelContext, params.run.senderId);
  const senderName = normalizeOptionalString(params.run.senderName);
  const senderUsername = normalizeOptionalString(params.run.senderUsername);
  const senderE164 = normalizeOptionalString(params.run.senderE164);
  const groupId = normalizeOptionalString(params.run.groupId);
  const groupChannel = normalizeOptionalString(params.run.groupChannel);
  const groupSpace = normalizeOptionalString(params.run.groupSpace);
  const spawnedBy = normalizeOptionalString(params.run.spawnedBy);
  const policyProvider = normalizeOptionalLowercaseString(params.run.messageProvider);
  const messageProvider =
    resolveGatewayMessageChannel(params.run.messageChannel ?? params.run.messageProvider) ??
    (isToolPolicyMessageProvider(policyProvider) ? policyProvider : undefined);
  const currentChannelId = normalizeOptionalString(params.run.currentChannelId);
  const currentMessagingTarget = normalizeOptionalString(params.run.currentMessagingTarget);
  const nativeChannelId = normalizeOptionalString(params.run.chatId);
  const grantedToolsAllow = params.run.cliToolAvailability?.openClaw;
  const delegationCapability = readCliMcpDelegationCapability(params.run);
  const factoryInputProvenance =
    params.run.inputProvenance ??
    readCurrentUserInputProvenance(params.run, params.run.promptOrigin === "host");
  const sourceReplyOnly =
    params.run.inputProvenance?.kind === "inter_session" &&
    params.run.inputProvenance.sourceTool === "subagent_announce" &&
    params.run.sourceReplyDeliveryMode === "message_tool_only" &&
    grantedToolsAllow?.length === 1 &&
    grantedToolsAllow[0] === "message";
  return {
    sessionKey,
    ...(Object.keys(requester).length > 0 ? { requester } : {}),
    requesterOrigin: captureRequesterOrigin({ ...params.run, sessionKey }),
    ...(params.run.toolPolicyCeilingOrigin
      ? { toolPolicyCeilingOrigin: structuredClone(params.run.toolPolicyCeilingOrigin) }
      : {}),
    operatorProfileId: params.run.operatorProfileId,
    conversationId: params.run.conversationId,
    chatType: params.run.chatType,
    ...(sessionPermissionPolicy ? { sessionPermissionPolicy } : {}),
    ...(params.run.conversationToolPolicy
      ? { conversationToolPolicy: structuredClone(params.run.conversationToolPolicy) }
      : {}),
    ...(params.run.trustedInternalHandoff
      ? { trustedInternalHandoff: params.run.trustedInternalHandoff }
      : {}),
    ...(params.run.trustedInternalHandoff || params.run.inputProvenance?.kind === "internal_system"
      ? { inputProvenance: params.run.inputProvenance }
      : factoryInputProvenance
        ? { recordedInputProvenance: factoryInputProvenance }
        : {}),
    runtimePolicySessionKey,
    // The grant's eventual toolsAllow can be a generated inventory. Only the
    // original run policy can explicitly preserve optional tools in Lean mode.
    localModelLeanPreserveToolNames: resolveLocalModelLeanPreserveToolNames({
      toolNames: isExactToolGrant(params.explicitToolsAllow)
        ? params.explicitToolsAllow.allow
        : collectExplicitAllowlist([{ allow: params.explicitToolsAllow }]),
      forceMessageTool: params.forceMessageTool,
    }),
    ...(params.runtimePolicyAgentId ? { runtimePolicyAgentId: params.runtimePolicyAgentId } : {}),
    agentId: params.agentId,
    sessionId: normalizeOptionalString(params.run.sessionId),
    ...(isSessionProjectMoveEligible(
      params.config,
      params.agentId,
      params.run.sessionEntry,
      params.run.cwd?.trim() || params.run.workspaceDir,
    )
      ? { sessionProjectMoveEligible: true }
      : {}),
    runId: normalizeOptionalString(params.run.runId),
    workspaceDir: params.run.workspaceDir,
    ...(normalizeOptionalString(params.run.cwd) ? { cwd: params.run.cwd?.trim() } : {}),
    ...(params.run.toolOverrides?.webSearch === false ? { webSearchDisabled: true as const } : {}),
    ...(params.run.toolBindings ? { toolBindings: structuredClone(params.run.toolBindings) } : {}),
    ...(params.run.toolExecutionAllow || params.run.controlOperation
      ? { toolExecutionAllow: [...(params.run.toolExecutionAllow ?? [])] }
      : {}),
    ...(delegationCapability ? { delegationCapability } : {}),
    ...(params.run.scheduledToolPolicy
      ? { scheduledToolPolicy: { ...params.run.scheduledToolPolicy } }
      : {}),
    ...(params.run.cronCreatorCallerOrigin
      ? { cronCreatorCallerOrigin: { ...params.run.cronCreatorCallerOrigin } }
      : {}),
    modelProvider: params.modelProvider,
    modelId: params.modelId,
    ...(params.run.requesterModel
      ? {
          requesterModel: {
            provider: params.run.requesterModel.provider,
            model: params.run.requesterModel.model,
          },
        }
      : {}),
    modelHasVision: params.run.modelHasVision,
    messageProvider,
    clientCaps: clientCaps.length > 0 ? clientCaps : undefined,
    gatewayUiCommandTarget: params.run.gatewayUiCommandTarget,
    ...(params.run.pinnedWidgetAuthoring === true ? { pinnedWidgetAuthoring: true } : {}),
    ...(params.run.progressCardVisibleInChat !== undefined
      ? { progressCardVisibleInChat: params.run.progressCardVisibleInChat }
      : {}),
    currentChannelId,
    ...(currentMessagingTarget ? { currentMessagingTarget } : {}),
    ...(nativeChannelId ? { nativeChannelId } : {}),
    currentThreadTs: normalizeOptionalString(params.run.currentThreadTs),
    currentMessageId:
      params.run.currentMessageId == null
        ? undefined
        : normalizeOptionalString(String(params.run.currentMessageId)),
    replyToMode: params.run.replyToMode,
    currentInboundAudio: params.run.currentInboundAudio === true ? true : undefined,
    accountId: normalizeOptionalString(params.run.agentAccountId),
    inboundEventKind: params.run.currentInboundEventKind,
    sourceReplyDeliveryMode: params.run.sourceReplyDeliveryMode,
    ...(sourceReplyOnly ? { sourceReplyOnly: true } : {}),
    taskSuggestionDeliveryMode: params.run.taskSuggestionDeliveryMode,
    requireExplicitMessageTarget: params.requireExplicitMessageTarget ? true : undefined,
    senderIsOwner: params.run.senderIsOwner === true,
    ...(params.run.gitContributorProfileId
      ? { gitContributorProfileId: params.run.gitContributorProfileId }
      : {}),
    nodeExecAllowed: true,
    ...(execSession ? { execSession } : {}),
    ...(execOverrides ? { execOverrides } : {}),
    ...(bashElevated ? { bashElevated } : {}),
    ...(params.run.trigger ? { trigger: params.run.trigger } : {}),
    ...(normalizeOptionalString(params.run.approvalReviewerDeviceId)
      ? { approvalReviewerDeviceId: params.run.approvalReviewerDeviceId?.trim() }
      : {}),
    ...(channelContext ? { channelContext } : {}),
    ...(senderName ? { senderName } : {}),
    ...(senderUsername ? { senderUsername } : {}),
    ...(senderE164 ? { senderE164 } : {}),
    ...(groupId ? { groupId } : {}),
    ...(groupChannel ? { groupChannel } : {}),
    ...(groupSpace ? { groupSpace } : {}),
    ...(spawnedBy ? { spawnedBy } : {}),
  };
}
