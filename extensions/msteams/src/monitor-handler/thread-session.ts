import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";

export function resolveMSTeamsRouteSessionKey(params: {
  baseSessionKey: string;
  isChannel: boolean;
  conversationMessageId?: string;
  replyToId?: string;
  privateSenderId?: string;
}): string {
  const channelThreadId = params.isChannel
    ? (params.conversationMessageId ?? params.replyToId)
    : undefined;
  const threadId = params.privateSenderId
    ? [channelThreadId, "private", params.privateSenderId].filter(Boolean).join(":")
    : channelThreadId;
  return resolveThreadSessionKeys({
    baseSessionKey: params.baseSessionKey,
    threadId,
    parentSessionKey: threadId ? params.baseSessionKey : undefined,
  }).sessionKey;
}
