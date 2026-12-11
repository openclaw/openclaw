import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { McpLoopbackRequestContext } from "../../gateway/mcp-grant-store.js";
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
import { captureRequesterOrigin } from "../requester-origin.js";
import { SESSION_PERMISSION_BY_EXEC_MODE } from "../session-permission-exec-mode.js";
import { isSessionProjectMoveEligible } from "../session-project-guidance.js";
import { resolveStoredSessionPermissionPolicy } from "../tool-fs-policy.js";
import type { RunCliAgentParams } from "./types.js";

const cliMcpDelegationCapability = Symbol("cliMcpDelegationCapability");

/** Final tool projection and host-only requester capture share the prepared CLI turn. */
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
  > = {},
) {
  if (!context) {
    return undefined;
  }
  const cronRequesterGrantIssuer = captureCronRequesterGrantIssuer(context.runId);
  const withCronManagementToolConstruction = bindCronManagementToolConstruction(context.runId);
  const personalToolParticipants = source.toolAuthorityFingerprint
    ? source.replyOperation?.personalToolParticipants
    : undefined;
  return {
    context: {
      ...context,
      ...(toolsAllow !== undefined ? { toolsAllow: [...toolsAllow] } : {}),
      // Only parent-observed native startup can fill this pending authority.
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

/** The run's skill narrowing, so loopback exec trusts only the skills this session admitted. */
function buildCliMcpAdmittedSkillScope(
  skillsSnapshot: RunCliAgentParams["skillsSnapshot"],
): McpLoopbackRequestContext["admittedSkillScope"] {
  const skillFilter = skillsSnapshot?.skillFilter;
  const skillOverrides = skillsSnapshot?.skillOverrides;
  if (!skillFilter && !skillOverrides) {
    return undefined;
  }
  return {
    ...(skillFilter ? { skillFilter: [...skillFilter] } : {}),
    ...(skillOverrides ? { skillOverrides: { ...skillOverrides } } : {}),
  };
}

export function buildCliMcpGrantContext(params: {
  run: RunCliAgentParams;
  config: OpenClawConfig;
  requireExplicitMessageTarget: boolean;
  agentId: string;
  runtimePolicyAgentId?: string;
  modelProvider: string;
  modelId: string;
}): McpLoopbackRequestContext {
  // MCP owns a canonical main target even when the native callback is sessionless.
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
  const admittedSkillScope = buildCliMcpAdmittedSkillScope(params.run.skillsSnapshot);
  const senderName = normalizeOptionalString(params.run.senderName);
  const senderUsername = normalizeOptionalString(params.run.senderUsername);
  const senderE164 = normalizeOptionalString(params.run.senderE164);
  const groupId = normalizeOptionalString(params.run.groupId);
  const groupChannel = normalizeOptionalString(params.run.groupChannel);
  const groupSpace = normalizeOptionalString(params.run.groupSpace);
  const spawnedBy = normalizeOptionalString(params.run.spawnedBy);
  // A tool-policy surface that is not a delivery channel ("voice") still filters tools, as it
  // does for an embedded run.
  const policyProvider = normalizeOptionalLowercaseString(params.run.messageProvider);
  const messageProvider =
    resolveGatewayMessageChannel(params.run.messageChannel ?? params.run.messageProvider) ??
    (isToolPolicyMessageProvider(policyProvider) ? policyProvider : undefined);
  const currentChannelId = normalizeOptionalString(params.run.currentChannelId);
  const grantedToolsAllow = params.run.cliToolAvailability?.openClaw;
  const delegationCapability = readCliMcpDelegationCapability(params.run);
  const factoryInputProvenance =
    params.run.inputProvenance ??
    readCurrentUserInputProvenance(params.run, params.run.promptOrigin === "host");
  // Trusted message-only completions stay restricted even when source routing
  // is missing; the message tool must fail closed instead of widening authority.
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
    operatorProfileId: params.run.operatorProfileId,
    conversationId: params.run.conversationId,
    chatType: params.run.chatType,
    ...(sessionPermissionPolicy ? { sessionPermissionPolicy } : {}),
    ...(admittedSkillScope ? { admittedSkillScope } : {}),
    ...(params.run.conversationToolPolicy
      ? { conversationToolPolicy: structuredClone(params.run.conversationToolPolicy) }
      : {}),
    ...(params.run.trustedInternalHandoff
      ? { trustedInternalHandoff: params.run.trustedInternalHandoff }
      : {}),
    // A direct input recorded by the host is a factory fact, never a requester-policy input.
    ...(params.run.trustedInternalHandoff || params.run.inputProvenance?.kind === "internal_system"
      ? { inputProvenance: params.run.inputProvenance }
      : factoryInputProvenance
        ? { recordedInputProvenance: factoryInputProvenance }
        : {}),
    runtimePolicySessionKey,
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
    // Control operations list the session's tools so their request prefix matches the turns';
    // only the run's own tools execute (none for compaction).
    ...(params.run.toolExecutionAllow || params.run.controlOperation
      ? { toolExecutionAllow: [...(params.run.toolExecutionAllow ?? [])] }
      : {}),
    // Same enforcement point for the fallback delegation gate, so an
    // unrestricted run keeps its exact prior grant shape.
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
    currentChannelId,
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
