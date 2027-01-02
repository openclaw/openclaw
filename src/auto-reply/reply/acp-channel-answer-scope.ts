import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import type { MsgContext } from "../templating.js";

export const NO_ACP_CHANNEL_ANSWER_SCOPE = "[]";

export function formatAcpChannelAnswerScope(params: {
  channel: string;
  accountId?: string;
  conversationId: string;
  threadId?: string | number | null;
  senderId: string;
}) {
  return JSON.stringify([
    params.channel,
    params.accountId ?? "default",
    params.conversationId,
    params.threadId == null ? null : String(params.threadId),
    params.senderId,
  ]);
}

export function resolveAcpChannelAnswerScope(ctx: MsgContext) {
  if (!ctx.SenderId?.trim()) {
    return undefined;
  }
  const observed = readConversationBindingRouteFacts(ctx)?.conversation;
  const channel = observed?.channel ?? ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
  const conversation =
    observed?.conversationId ?? ctx.OriginatingTo ?? ctx.NativeChannelId ?? ctx.To;
  if (!channel || !conversation) {
    return undefined;
  }
  return formatAcpChannelAnswerScope({
    channel,
    accountId: observed?.accountId ?? ctx.AccountId,
    conversationId: conversation,
    threadId: ctx.MessageThreadId,
    senderId: ctx.SenderId,
  });
}
