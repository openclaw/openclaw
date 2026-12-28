import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";

export function createTwitchSendReceipt(messageId?: string, channel?: string): MessageReceipt {
  return createMessageReceiptFromOutboundResults({
    results: messageId ? [{ channel: "twitch", messageId, conversationId: channel }] : [],
    kind: "text",
    messageIdSource: "local",
  });
}
