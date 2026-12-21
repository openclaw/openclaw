import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import type { sendGoogleChatMessage } from "./api.js";

export function googleChatSendResult(
  space: string,
  sent: Awaited<ReturnType<typeof sendGoogleChatMessage>>,
) {
  const messageId = sent?.messageName?.trim() ?? "";
  return {
    ...(sent === null ? { outcome: "not_sent" as const } : {}),
    messageId,
    chatId: space,
    receipt: createMessageReceiptFromOutboundResults({
      results: messageId
        ? [{ channel: "googlechat", messageId, chatId: space, conversationId: space }]
        : [],
      threadId: sent?.threadName,
      kind: "text",
    }),
  };
}
