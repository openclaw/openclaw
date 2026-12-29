import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function buildTelegramInboundDebounceKey(params: {
  accountId?: string | null;
  conversationKey: string;
  senderId: string;
}): string {
  return `telegram:${params.accountId?.trim() || "default"}:${params.conversationKey}:${params.senderId}`;
}

type TelegramSenderFields = { from?: unknown; sender_chat?: unknown; chat?: unknown };

export function resolveTelegramBatchSenderId(
  msg: TelegramSenderFields,
  isChannelPost: boolean,
): string {
  const sender = isChannelPost ? (msg.sender_chat ?? msg.from ?? msg.chat) : msg.from;
  return isRecord(sender) && typeof sender.id === "number" ? String(sender.id) : "";
}
