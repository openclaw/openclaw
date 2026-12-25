import type { messagingApi } from "@line/bot-sdk";
import {
  createAcceptedChannelDeliveryResult,
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
  type ChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { buildLineQuickReplyFallbackText } from "./quick-reply-fallback.js";
import { withoutLineQuoteTokens } from "./quote-tokens.js";
import { isDefinitiveLineBadRequest } from "./send-retry.js";
import type { LineSendResult } from "./types.js";

type Message = messagingApi.Message;

export function getLinePushRecoveryMessages(params: {
  error: unknown;
  failedBatch: readonly Message[];
  unattemptedTail: readonly Message[];
  includeFailedBatch?: boolean;
  quickReplyLabels: readonly string[];
}): messagingApi.TextMessage[] {
  const { error, failedBatch, unattemptedTail } = params;
  if (
    !isDefinitiveLineBadRequest(error) ||
    !failedBatch.some((message) => message.type !== "text")
  ) {
    return [];
  }
  const candidates = [
    ...(params.includeFailedBatch === false ? [] : failedBatch),
    ...unattemptedTail,
  ];
  const texts = (withoutLineQuoteTokens(candidates) ?? candidates).filter(
    (message) => message.type === "text",
  );
  const quickReply = candidates.find((message) => message.quickReply)?.quickReply;
  if (quickReply) {
    const last = texts.at(-1);
    if (last) {
      texts[texts.length - 1] = { ...last, quickReply };
    } else {
      texts.push({
        type: "text",
        text: buildLineQuickReplyFallbackText(params.quickReplyLabels),
        quickReply,
      });
    }
  }
  return texts;
}

export async function deliverLinePushBatches(params: {
  messages: readonly Message[];
  quickReplyLabels?: readonly string[];
  push: (batch: Message[]) => Promise<LineSendResult>;
  onAccepted?: (result: LineSendResult) => void | Promise<void>;
}): Promise<LineSendResult> {
  const accepted: LineSendResult[] = [];
  const acceptedDelivery = (partial?: ChannelPartialDeliveryError["deliveryResult"]) => {
    const delivery = createAcceptedChannelDeliveryResult({
      results: accepted,
      deliveryResults: partial ? [partial] : undefined,
    });
    delivery.receipt.parts = delivery.receipt.parts.map((part, index) => ({ ...part, index }));
    return delivery;
  };

  const pushBatches = async (messages: readonly Message[]) => {
    for (let i = 0; i < messages.length; i += 5) {
      const batch = messages.slice(i, i + 5);
      let result: LineSendResult;
      try {
        result = await params.push(batch);
      } catch (error) {
        return { error, failedBatch: batch, unattemptedTail: messages.slice(i + batch.length) };
      }
      accepted.push(result);
      try {
        await params.onAccepted?.(result);
      } catch (error) {
        throw createChannelPartialDeliveryError(error, acceptedDelivery());
      }
    }
    return undefined;
  };

  const failed = await pushBatches(params.messages);
  if (failed) {
    const recovery = getLinePushRecoveryMessages({
      ...failed,
      quickReplyLabels: params.quickReplyLabels ?? [],
    });
    const { error } = (await pushBatches(recovery)) ?? failed;
    if (accepted.length) {
      const partial = isChannelPartialDeliveryError(error) ? error : undefined;
      throw createChannelPartialDeliveryError(partial?.cause ?? error, {
        ...partial?.deliveryResult,
        ...acceptedDelivery(partial?.deliveryResult),
      });
    }
    throw error;
  }
  const last = accepted.at(-1);
  if (!last) {
    throw new Error("Message must be non-empty for LINE sends");
  }
  return accepted.length === 1 ? last : { ...last, receipt: acceptedDelivery().receipt };
}
