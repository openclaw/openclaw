import { resolveConfiguredCommandOwners } from "../../auto-reply/command-owner-facts.js";
import type { SessionDeliveryState } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOwnerPromptNumbers } from "../owner-display.js";
import { resolveSessionPromptRoute } from "../runtime-capabilities.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";

/**
 * Owners are a config fact of the session's conversation: a session with a stored external route
 * shows that route's owners on every turn source (completions, sessions_send, session events).
 * Prompt display only; command authority stays with each turn's sender.
 */
export function resolveSessionOwnerPromptNumbers(
  cfg: OpenClawConfig,
  delivery: SessionDeliveryState | undefined,
  current: { channel?: string; accountId?: string | null },
): string[] | undefined {
  const route = resolveSessionPromptRoute(delivery, current);
  return resolveOwnerPromptNumbers({
    ownerNumbers: resolveConfiguredCommandOwners(cfg, {
      channel: route.channel,
      accountId: route.accountId ?? undefined,
    }),
  });
}

/** Project admitted command facts into embedded and CLI tool and prompt construction. */
export function buildCommandAttemptToolContext(
  params: Pick<
    AgentAttemptParams,
    "cfg" | "messageChannel" | "opts" | "runContext" | "sessionEntry" | "spawnedBy"
  >,
) {
  return {
    requesterOrigin: params.opts.requesterOrigin,
    operatorProfileId: params.opts.operatorAuthority?.profileId,
    conversationId: params.opts.requesterOrigin?.conversationId ?? params.runContext.chatId,
    chatType: params.opts.requesterOrigin?.chatType,
    messageChannel: params.messageChannel,
    messageProvider: params.opts.messageProvider ?? params.messageChannel,
    agentAccountId: params.runContext.accountId,
    groupId: params.runContext.groupId,
    groupChannel: params.runContext.groupChannel,
    groupSpace: params.runContext.groupSpace,
    spawnedBy: params.spawnedBy,
    currentChannelId: params.runContext.currentChannelId,
    chatId: params.runContext.chatId,
    channelContext: params.runContext.channelContext,
    currentThreadTs: params.runContext.currentThreadTs,
    currentInboundAudio: params.runContext.currentInboundAudio,
    replyToMode: params.runContext.replyToMode,
    senderId: params.runContext.senderId,
    senderName: params.runContext.senderName,
    senderUsername: params.runContext.senderUsername,
    senderE164: params.runContext.senderE164,
    mcpRequesterProfileId: params.runContext.mcpRequesterProfileId,
    senderIsOwner: params.opts.senderIsOwner,
    ownerNumbers: resolveSessionOwnerPromptNumbers(params.cfg, params.sessionEntry?.delivery, {
      channel: params.messageChannel,
      accountId: params.runContext.accountId,
    }),
    gitContributorProfileId: params.opts.gitContributorProfileId,
    scheduledToolPolicy: params.opts.scheduledToolPolicy,
    pinnedWidgetAuthoring: params.opts.pinnedWidgetAuthoring,
  };
}
