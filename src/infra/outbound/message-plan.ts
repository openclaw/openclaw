import {
  chunkByParagraph,
  chunkMarkdownTextWithMode,
  type ChunkMode,
} from "../../auto-reply/chunk.js";
import type { OutboundDeliveryFormattingOptions } from "./formatting.js";
import type { ReplyToOverride } from "./reply-policy.js";

export type OutboundMessageSendOverrides = ReplyToOverride & {
  threadId?: string | number | null;
  audioAsVoice?: boolean;
  filename?: string;
  routingFileName?: string;
  formatting?: OutboundDeliveryFormattingOptions;
  deliveryPartIndex?: number;
  deliveryPartCount?: number;
};

type OutboundTextMessageUnit = {
  text: string;
  overrides: OutboundMessageSendOverrides;
};

type OutboundMessageChunker = (
  text: string,
  limit: number,
  ctx?: { formatting?: OutboundDeliveryFormattingOptions },
) => string[];

type PlanReplyToConsumption = <T extends OutboundMessageSendOverrides>(overrides: T) => T;

type DurableMediaFanoutContext = {
  channel: string;
  requiredUnknownSendReconciliation?: boolean;
  renderedBatchPlan?: { items: Array<{ mediaUrls: readonly string[] }> };
};

export function assertStableMediaFanout(
  params: DurableMediaFanoutContext,
  payloadIndex: number,
  originalMediaCount: number,
  effective: { mediaUrls: readonly unknown[] },
): void {
  if (!params.requiredUnknownSendReconciliation) {
    return;
  }
  const plannedMediaCount =
    params.renderedBatchPlan?.items[payloadIndex]?.mediaUrls.length ?? originalMediaCount;
  if (plannedMediaCount !== effective.mediaUrls.length) {
    throw new Error(
      `Required durable message send changed platform fan-out after outbound transforms for ${params.channel}`,
    );
  }
}

function withPlannedReplyTo(
  overrides: OutboundMessageSendOverrides,
  consumeReplyTo?: PlanReplyToConsumption,
): OutboundMessageSendOverrides {
  return consumeReplyTo ? consumeReplyTo({ ...overrides }) : { ...overrides };
}

export function planOutboundTextMessageUnits(params: {
  text: string;
  overrides: OutboundMessageSendOverrides;
  chunker?: OutboundMessageChunker | null;
  chunkerMode?: "text" | "markdown";
  chunkedTextFormatting?: OutboundDeliveryFormattingOptions;
  textLimit?: number;
  chunkMode?: ChunkMode;
  formatting?: OutboundDeliveryFormattingOptions;
  consumeReplyTo?: PlanReplyToConsumption;
}): OutboundTextMessageUnit[] {
  const planTextUnit = (
    text: string,
    deliveryPartIndex: number,
    chunkedTextFormatting?: OutboundDeliveryFormattingOptions,
  ): OutboundTextMessageUnit => {
    const overrides = {
      ...withPlannedReplyTo(params.overrides, params.consumeReplyTo),
      deliveryPartIndex,
    };
    return {
      text,
      overrides: chunkedTextFormatting
        ? { ...overrides, formatting: { ...overrides.formatting, ...chunkedTextFormatting } }
        : overrides,
    };
  };

  const units: OutboundTextMessageUnit[] = [];
  if (!params.chunker || params.textLimit === undefined) {
    units.push(planTextUnit(params.text, 0));
  } else {
    const blockChunks =
      params.chunkMode !== "newline"
        ? [params.text]
        : (params.chunkerMode ?? "text") === "markdown"
          ? chunkMarkdownTextWithMode(params.text, params.textLimit, "newline")
          : chunkByParagraph(params.text, params.textLimit, { splitLongParagraphs: false });
    if (!blockChunks.length && params.text) {
      blockChunks.push(params.text);
    }

    for (const blockChunk of blockChunks) {
      const chunks = params.formatting
        ? params.chunker(blockChunk, params.textLimit, { formatting: params.formatting })
        : params.chunker(blockChunk, params.textLimit);
      for (const chunk of chunks.length === 0 && blockChunk ? [blockChunk] : chunks) {
        units.push(planTextUnit(chunk, units.length, params.chunkedTextFormatting));
      }
    }
  }
  for (const unit of units) {
    unit.overrides.deliveryPartCount = units.length;
  }
  return units;
}

export function planOutboundMediaMessageUnits(params: {
  caption: string;
  mediaUrls: readonly string[];
  mediaNames?: readonly ({ filename?: string; routingFileName?: string } | undefined)[];
  overrides: OutboundMessageSendOverrides;
  consumeReplyTo?: PlanReplyToConsumption;
}) {
  const deliveryPartCount = params.mediaUrls.length;
  return params.mediaUrls.map((mediaUrl, index) => ({
    mediaUrl,
    ...(index === 0 ? { caption: params.caption } : {}),
    overrides: {
      ...withPlannedReplyTo(params.overrides, params.consumeReplyTo),
      ...(params.mediaNames?.[index]?.filename
        ? { filename: params.mediaNames[index].filename }
        : {}),
      ...(params.mediaNames?.[index]?.routingFileName
        ? { routingFileName: params.mediaNames[index].routingFileName }
        : {}),
      deliveryPartIndex: index,
      deliveryPartCount,
    },
  }));
}
