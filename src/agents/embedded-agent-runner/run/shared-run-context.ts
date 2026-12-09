import type { SessionEntry } from "../../../config/sessions/types.js";
import {
  capturePluginPromptBuildRequesterContext,
  type PluginPromptBuildRequesterCaptureInput,
  type PluginPromptBuildRequesterContext,
} from "../../../plugins/runtime/prompt-build-requester-context.js";
import { resolveTrustedGroupId } from "../../agent-tools.policy.js";
import type { EmbeddedForegroundPromptContext } from "./params.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function projectEmbeddedMessageContext(run: Partial<EmbeddedForegroundPromptContext>) {
  return {
    requesterOrigin: run.requesterOrigin,
    operatorProfileId: run.operatorProfileId,
    conversationId: run.conversationId,
    sessionPromptDelivery: run.sessionPromptDelivery,
    senderId: run.senderId,
    senderName: run.senderName,
    senderUsername: run.senderUsername,
    senderE164: run.senderE164,
    senderIsOwner: run.senderIsOwner,
    gitContributorProfileId: run.gitContributorProfileId,
    approvalReviewerDeviceId: run.approvalReviewerDeviceId,
    currentChannelId: run.currentChannelId,
    chatId: run.chatId,
    channelContext: run.channelContext,
    currentMessagingTarget: run.currentMessagingTarget,
    currentThreadTs: run.currentThreadTs,
    currentMessageId: run.currentMessageId,
    currentInboundAudio: run.currentInboundAudio,
    replyToMode: run.replyToMode,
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

export function captureAttemptPromptBuildRequesterContext(
  params: PluginPromptBuildRequesterCaptureInput & {
    runtimePolicySessionKey?: string | null;
    sandboxSessionKey?: string | null;
    spawnedBy?: string | null;
    sessionEntry?: Pick<SessionEntry, "chatType">;
  },
): PluginPromptBuildRequesterContext {
  const baseSessionKey =
    params.runtimePolicySessionKey ?? params.sandboxSessionKey ?? params.sessionKey;
  const sessionKey =
    !params.requesterOrigin &&
    params.groupId &&
    params.spawnedBy &&
    resolveTrustedGroupId({ groupId: params.groupId, sessionKey: baseSessionKey }).dropped &&
    !resolveTrustedGroupId({ groupId: params.groupId, sessionKey: params.spawnedBy }).dropped
      ? params.spawnedBy
      : baseSessionKey;
  return capturePluginPromptBuildRequesterContext({
    ...params,
    sessionKey,
    chatType: params.chatType ?? params.sessionEntry?.chatType,
  });
}
