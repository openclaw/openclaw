import { resolveConfiguredCommandOwners } from "../../auto-reply/command-owner-facts.js";
import { resolveOwnerPromptNumbers } from "../owner-display.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import { resolveSessionPromptRoute } from "../runtime-capabilities.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";

export function buildCommandAttemptToolContext(
  params: Pick<
    AgentAttemptParams,
    "cfg" | "messageChannel" | "opts" | "runContext" | "sessionEntry" | "spawnedBy"
  >,
) {
  const ownerRoute = resolveSessionPromptRoute(params.sessionEntry?.delivery, {
    channel: params.messageChannel,
    accountId: params.runContext.accountId,
  });
  const { opts } = params;
  const forwardedToAnotherSession =
    opts.inputProvenance?.kind === "inter_session" &&
    opts.sessionKey &&
    opts.sessionKey !== opts.requesterOrigin?.sessionKey &&
    (opts.replyTo ?? opts.to);
  return {
    requesterOrigin:
      opts.requesterOrigin ??
      (params.runContext.groupParentId
        ? captureRequesterOrigin({
            ...params.runContext,
            sessionKey: opts.sessionKey,
            messageProvider: opts.messageProvider ?? params.messageChannel,
            agentAccountId: params.runContext.accountId,
          })
        : undefined),
    toolPolicyCeilingOrigin: params.opts.toolPolicyCeilingOrigin,
    operatorProfileId: params.opts.operatorAuthority?.profileId,
    conversationId: params.opts.requesterOrigin?.conversationId ?? params.runContext.chatId,
    messageThreadId: forwardedToAnotherSession
      ? opts.threadId
      : (opts.requesterOrigin?.messageThreadId ?? opts.threadId ?? undefined),
    chatType: params.opts.requesterOrigin?.chatType,
    messageChannel: params.messageChannel,
    messageProvider: params.opts.messageProvider ?? params.messageChannel,
    agentAccountId: params.runContext.accountId,
    messageActionTurnCapability: params.opts.messageActionTurnCapability,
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
    ownerNumbers: resolveOwnerPromptNumbers({
      ownerNumbers: resolveConfiguredCommandOwners(params.cfg, {
        channel: ownerRoute.channel,
        accountId: ownerRoute.accountId ?? undefined,
      }),
    }),
    gitContributorProfileId: params.opts.gitContributorProfileId,
    scheduledToolPolicy: params.opts.scheduledToolPolicy,
    pinnedWidgetAuthoring: params.opts.pinnedWidgetAuthoring,
  };
}
