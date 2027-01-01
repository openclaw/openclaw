import type { messagingApi } from "@line/bot-sdk";
import {
  createAcceptedChannelDeliveryResult,
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
  type ChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { normalizeLineMessage } from "./actions.js";
import { getLineAttachmentUrl, intactLineAttachmentText } from "./attachment-link.js";
import { buildLineQuickReplyFallbackMessages } from "./quick-reply-fallback.js";
import { withoutLineQuoteTokens } from "./quote-tokens.js";
import { isDefinitiveLineBadRequest } from "./send-retry.js";
import { boundLineTextMessages } from "./text-limit.js";
import type { LineSendResult } from "./types.js";

type Message = messagingApi.Message;

export function getLineRecoveryText(
  candidates: readonly Message[],
  textLimit: number,
): messagingApi.TextMessage[] {
  const texts: messagingApi.TextMessage[] = [];
  for (const message of candidates) {
    if (message.type === "text") {
      texts.push(message);
    } else {
      const url = getLineAttachmentUrl(message);
      if (url !== undefined) {
        texts.push(intactLineAttachmentText(url));
      }
    }
  }
  const carrier = candidates.find((message) => message.quickReply);
  const quickReply = carrier && normalizeLineMessage(carrier).quickReply;
  if (quickReply) {
    if (texts.length === 0) {
      texts.push(...buildLineQuickReplyFallbackMessages(quickReply, textLimit));
    }
    const last = texts.at(-1);
    if (last) {
      texts[texts.length - 1] = { ...last, quickReply };
    }
  }
  return texts;
}

export async function deliverLinePushBatches(params: {
  messages: readonly Message[];
  textLimit: number;
  preparationError?: Error;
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

  const failed = await pushBatches(boundLineTextMessages(params.messages, params.textLimit));
  if (failed) {
    const { failedBatch, unattemptedTail } = failed;
    const recovery =
      isDefinitiveLineBadRequest(failed.error) &&
      failedBatch.some((message) => message.type !== "text")
        ? getLineRecoveryText(
            [...(withoutLineQuoteTokens(failedBatch) ?? failedBatch), ...unattemptedTail],
            params.textLimit,
          )
        : [];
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
  if (params.preparationError) {
    throw createChannelPartialDeliveryError(params.preparationError, acceptedDelivery());
  }
  return accepted.length === 1 ? last : { ...last, receipt: acceptedDelivery().receipt };
}
