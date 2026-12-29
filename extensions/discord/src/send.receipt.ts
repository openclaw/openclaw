import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptPart,
  type MessageReceiptPartKind,
  type MessageReceiptSourceResult,
} from "openclaw/plugin-sdk/channel-outbound";
import { attachChannelToResults } from "openclaw/plugin-sdk/channel-send-result";
import type { DiscordReplyReference } from "./reply-reference.js";
import type { DiscordSendResult } from "./send.types.js";

export type DiscordReceiptResultSource = {
  id?: string | null;
  channel_id?: string | null;
  platformMessageIds?: readonly string[];
};

export function toDiscordOutboundDeliveryResult<T extends { channelId: string }>(result: T) {
  const { channelId, ...delivery } = result;
  return { ...delivery, target: { kind: "channel" as const, id: channelId } };
}

export function createDiscordSendReceiptFromResults(params: {
  results: readonly DiscordSendResult[];
  threadId?: string;
}): MessageReceipt {
  const receipt = createMessageReceiptFromOutboundResults({
    results: attachChannelToResults("discord", params.results),
    threadId: params.threadId,
  });
  receipt.parts.forEach((part, index) => {
    Object.assign(part, {
      index,
      threadId: part.threadId,
      replyToId: part.replyToId,
      raw: part.raw,
    });
  });
  return receipt;
}

export function createDiscordSendReceipt(params: {
  platformMessageIds: readonly string[];
  channelId?: string;
  kind: MessageReceiptPartKind;
  threadId?: string;
  reply?: DiscordReplyReference;
}): MessageReceipt {
  const platformMessageIds = params.platformMessageIds
    .map((messageId) => messageId.trim())
    .filter(Boolean);
  const results = platformMessageIds.map((messageId, index) => {
    const result: MessageReceiptSourceResult & { receipt?: MessageReceipt } = {
      channel: "discord",
      messageId,
    };
    if (params.channelId) {
      result.channelId = params.channelId;
    }
    if (params.reply?.scope === "first" && index === 0) {
      result.receipt = createMessageReceiptFromOutboundResults({
        results: [{ ...result }],
        kind: params.kind,
        threadId: params.threadId,
        replyToId: params.reply.messageId,
      });
    }
    return result;
  });
  return createMessageReceiptFromOutboundResults({
    results,
    kind: params.kind,
    threadId: params.threadId,
    replyToId: params.reply?.scope === "all" ? params.reply.messageId : undefined,
  });
}

export function createDiscordSendResult(params: {
  result: DiscordReceiptResultSource;
  fallbackChannelId: string;
  kind: MessageReceiptPartKind;
  threadId?: string | number;
  reply?: DiscordReplyReference;
  media?: MessageReceiptPart["media"];
}): DiscordSendResult {
  const messageId = params.result.id ?? "";
  const channelId = params.result.channel_id ?? params.fallbackChannelId;
  const receipt = createDiscordSendReceipt({
    platformMessageIds: params.result.platformMessageIds?.length
      ? params.result.platformMessageIds
      : [messageId],
    channelId,
    kind: params.kind,
    threadId: params.threadId == null ? undefined : String(params.threadId),
    reply: params.reply,
  });
  const [part] = receipt.parts;
  if (part && params.media) {
    part.media = params.media;
  }
  return { messageId, channelId, receipt };
}
