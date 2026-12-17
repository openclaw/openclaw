import type { EmbeddedForegroundPromptContext } from "./params.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type EmbeddedSharedContextSource = Partial<Omit<EmbeddedForegroundPromptContext, "toolsAllow">>;

export function projectEmbeddedSenderRoutingContext(run: EmbeddedSharedContextSource) {
  return {
    requesterOrigin: run.requesterOrigin,
    operatorProfileId: run.operatorProfileId,
    conversationId: run.conversationId,
    senderId: run.senderId,
    senderName: run.senderName,
    senderUsername: run.senderUsername,
    senderE164: run.senderE164,
    senderIsOwner: run.senderIsOwner,
    gitContributorProfileId: run.gitContributorProfileId,
    approvalReviewerDeviceId: run.approvalReviewerDeviceId,
    currentChannelId: run.currentChannelId,
    currentMessagingTarget: run.currentMessagingTarget,
    currentThreadTs: run.currentThreadTs,
    currentMessageId: run.currentMessageId,
    replyToMode: run.replyToMode,
  };
}

export type EmbeddedSenderRoutingContextKey = keyof ReturnType<
  typeof projectEmbeddedSenderRoutingContext
>;

export function projectEmbeddedMessageContext(run: EmbeddedSharedContextSource) {
  return {
    ...projectEmbeddedSenderRoutingContext(run),
    sessionPromptDelivery: run.sessionPromptDelivery,
    chatId: run.chatId,
    channelContext: run.channelContext,
    currentInboundAudio: run.currentInboundAudio,
  };
}

export function projectEmbeddedConversationContext(run: EmbeddedSharedContextSource) {
  return {
    clientCaps: run.clientCaps,
    gatewayUiCommandTarget: run.gatewayUiCommandTarget,
    chatType: run.chatType,
    agentAccountId: run.agentAccountId,
    messageTo: run.messageTo,
    messageThreadId: run.messageThreadId,
    messageActionTurnCapability: run.messageActionTurnCapability,
    groupId: run.groupId,
    groupChannel: run.groupChannel,
    groupSpace: run.groupSpace,
    memberRoleIds: run.memberRoleIds,
    spawnedBy: run.spawnedBy,
    scheduledToolPolicy: run.scheduledToolPolicy,
    sourceReplyDeliveryMode: run.sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: run.taskSuggestionDeliveryMode,
  };
}

export type EmbeddedConversationContextKey = keyof ReturnType<
  typeof projectEmbeddedConversationContext
>;

export function projectEmbeddedPromptExecutionContext<TToolsAllow = string[]>(
  run: EmbeddedSharedContextSource & { toolsAllow?: TToolsAllow },
) {
  return {
    promptCacheKey: run.promptCacheKey,
    reasoningLevel: run.reasoningLevel,
    messageChannel: run.messageChannel,
    messageProvider: run.messageProvider,
    trigger: run.trigger,
    conversationToolPolicy: run.conversationToolPolicy,
    conversationRecall: run.conversationRecall,
    requireExplicitMessageTarget: run.requireExplicitMessageTarget,
    disableMessageTool: run.disableMessageTool,
    toolOverrides: run.toolOverrides,
    permissionMode: run.permissionMode,
    execOverrides: run.execOverrides,
    currentInboundEventKind: run.currentInboundEventKind,
    clientTools: run.clientTools,
    disableTools: run.disableTools,
    promptMode: run.promptMode,
    forceMessageTool: run.forceMessageTool,
    allowGatewaySubagentBinding: run.allowGatewaySubagentBinding,
    silentReplyPromptMode: run.silentReplyPromptMode,
    ownerNumbers: run.ownerNumbers,
    toolsAllow: run.toolsAllow,
    runtimePluginToolGrant: run.runtimePluginToolGrant,
    inputProvenance: run.inputProvenance,
  };
}

export function projectTrajectorySessionTarget(
  target: EmbeddedRunAttemptParams["sessionTarget"],
  omitMissing = false,
) {
  const sessionTarget =
    target?.agentId && target.sessionId && target.sessionKey && target.storePath
      ? {
          agentId: target.agentId,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
        }
      : undefined;
  return omitMissing && !sessionTarget ? {} : { sessionTarget };
}
