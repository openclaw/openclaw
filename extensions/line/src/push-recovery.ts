import type { messagingApi } from "@line/bot-sdk";
import {
  createAcceptedChannelDeliveryResult,
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeLineMessage } from "./actions.js";
import { getLineAttachmentUrl, intactLineAttachmentText } from "./attachment-link.js";
import { buildLineQuickReplyFallbackMessages } from "./quick-reply-fallback.js";
import { withoutLineQuoteTokens } from "./quote-tokens.js";
import { isDefinitiveLineBadRequest, lineReplyFailureAction } from "./send-retry.js";
import { boundLineTextMessages } from "./text-limit.js";
import type { LineSendResult } from "./types.js";

type Message = messagingApi.Message;

function getLineRecoveryText(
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
  preparationError?: unknown;
  claimReplyToken?: () => string | undefined;
  reply?: (replyToken: string, batch: Message[]) => Promise<LineSendResult>;
  push: (batch: Message[]) => Promise<LineSendResult>;
  onAccepted?: (result: LineSendResult) => void | Promise<void>;
}): Promise<LineSendResult> {
  const accepted: LineSendResult[] = [];
  const evidence: Partial<LineSendResult>[] = [];
  let firstError: unknown;
  const acceptedDelivery = () => {
    const delivery = createAcceptedChannelDeliveryResult({ results: evidence });
    delivery.receipt.parts = delivery.receipt.parts.map((part, index) => ({ ...part, index }));
    return delivery;
  };

  const sendBatches = async (messages: readonly Message[], send = params.push) => {
    for (let i = 0; i < messages.length; i += 5) {
      const batch = messages.slice(i, i + 5);
      let result: LineSendResult;
      try {
        result = await send(batch);
      } catch (error) {
        if (isChannelPartialDeliveryError(error)) {
          firstError ??= error;
          const deliveryResults = [error.deliveryResult];
          evidence.push(createAcceptedChannelDeliveryResult({ deliveryResults }));
          if (lineReplyFailureAction(error) !== "stop") {
            continue;
          }
        }
        return { error, failedBatch: batch, unattemptedTail: messages.slice(i + batch.length) };
      }
      accepted.push(result);
      evidence.push(result);
      try {
        await params.onAccepted?.(result);
      } catch (error) {
        throw createChannelPartialDeliveryError(error, acceptedDelivery());
      }
    }
    return undefined;
  };

  const failure = (error: unknown): unknown => {
    const reported = (evidence.length > 0 && params.preparationError) || (firstError ?? error);
    const partial = isChannelPartialDeliveryError(reported) ? reported : undefined;
    return evidence.length === 0 || (partial && evidence.length === 1)
      ? reported
      : createChannelPartialDeliveryError(partial?.cause ?? reported, acceptedDelivery());
  };

  let pending: readonly Message[] = boundLineTextMessages(params.messages, params.textLimit);
  const { reply } = params;
  const replyToken = pending.length > 0 ? params.claimReplyToken?.() : undefined;
  if (reply && replyToken) {
    const failed = await sendBatches(pending.slice(0, 5), (batch) => reply(replyToken, batch));
    const action = failed && lineReplyFailureAction(failed.error);
    if (action === "stop") {
      throw failure(failed?.error);
    }
    if (action === "push") {
      logVerbose(`line: reply token failed, falling back to push: ${String(failed?.error)}`);
    } else {
      firstError ??= failed?.error;
      pending = pending.slice(5);
    }
  }

  const failed = await sendBatches(pending);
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
    throw failure(((await sendBatches(recovery)) ?? failed).error);
  }
  const last = accepted.at(-1);
  const incomplete = firstError ?? params.preparationError;
  if (!last || incomplete) {
    throw failure(incomplete ?? new Error("Message must be non-empty for LINE sends"));
  }
  return accepted.length === 1 ? last : { ...last, receipt: acceptedDelivery().receipt };
}
