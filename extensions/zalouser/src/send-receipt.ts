import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";

export function createZalouserSendReceipt(params: {
  messageId?: string;
  platformMessageIds?: readonly (string | null | undefined)[];
  conversationId: string;
  kind?: MessageReceiptPartKind;
}): MessageReceipt {
  const platformMessageIds = (params.platformMessageIds ?? [params.messageId])
    .map((messageId) => messageId?.trim())
    .filter((messageId): messageId is string => Boolean(messageId));
  return createMessageReceiptFromOutboundResults({
    results: platformMessageIds.map((messageId) => ({
      channel: "zalouser",
      messageId,
      conversationId: params.conversationId,
    })),
    kind: params.kind ?? "unknown",
  });
}
