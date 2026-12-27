import type { Message } from "grammy/types";
import type { ChannelBotLoopProtectionFacts } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

function isOtherBotAuthor(msg: Message, botUserId: number): boolean {
  const sender = msg.from;
  if (sender?.is_bot !== true || sender.id === botUserId) {
    return false;
  }
  const senderChat = msg.sender_chat;
  if (sender.id === senderChat?.id || (msg.chat.type !== "private" && sender.id === msg.chat.id)) {
    return false;
  }
  return !senderChat || (senderChat.type === "channel" && senderChat.id === msg.chat.id);
}

export function resolveTelegramBotLoopProtection(params: {
  cfg: OpenClawConfig;
  accountId: string;
  msg: Message;
  botUserId: number | undefined;
}): ChannelBotLoopProtectionFacts | undefined {
  const sender = params.msg.from;
  if (!sender || params.botUserId == null || !isOtherBotAuthor(params.msg, params.botUserId)) {
    return undefined;
  }
  return {
    scopeId: params.accountId,
    conversationId: String(params.msg.chat.id),
    senderId: String(sender.id),
    receiverId: String(params.botUserId),
    eventId: String(params.msg.message_id),
    defaultsConfig: params.cfg.channels?.defaults?.botLoopProtection,
    defaultEnabled: true,
    nowMs: params.msg.date * 1000,
  };
}
