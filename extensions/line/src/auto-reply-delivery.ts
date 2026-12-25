import type { messagingApi } from "@line/bot-sdk";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { chunkMarkdownText, type ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import type { FlexContainer } from "./flex-templates/types.js";
import { chunkLineText, processLineMessage } from "./markdown-to-line.js";
import { buildLineMediaMessage } from "./outbound-media.js";
import { deliverLinePushBatches, getLineRecoveryText } from "./push-recovery.js";
import { buildLineQuickReplyFallbackText } from "./quick-reply-fallback.js";
import {
  applyLineQuoteToken,
  canCarryLineQuoteToken,
  reportLineQuoteCarrierMissing,
  resolveLineQuoteToken,
} from "./quote-tokens.js";
import { createLineQuickReply } from "./rich-messages.js";
import { explainLineRefusal, lineReplyFailureAction } from "./send-retry.js";
import { pushMessagesLine, replyMessageLine } from "./send.js";
import {
  buildTemplateMessageFromPayload,
  createFlexMessage,
  createLocationMessage,
} from "./template-messages.js";
import type { LineChannelData, LineQuickReplyItem } from "./types.js";

type LineAutoReplyDeliveryResult =
  | { status: "delivered"; replyTokenUsed: boolean; visibleReplySent: boolean }
  | { status: "partial"; replyTokenUsed: boolean; visibleReplySent: true; error: Error };

function toLineDeliveryError(error: unknown): Error {
  return error instanceof Error ? error : new Error("LINE message send failed", { cause: error });
}

function markLineVisibleDeliveryError(error: unknown): Error {
  const deliveryError = toLineDeliveryError(error);
  Object.assign(deliveryError, { sentBeforeError: true, visibleReplySent: true });
  return deliveryError;
}

export async function deliverLineAutoReply(params: {
  payload: ReplyPayload;
  lineData: LineChannelData;
  to: string;
  replyToken?: string | null;
  replyTokenUsed: boolean;
  accountId?: string;
  cfg: OpenClawConfig;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  textLimit: number;
  onReplyError?: (err: unknown) => void;
}): Promise<LineAutoReplyDeliveryResult> {
  const { payload, lineData, replyToken, accountId, to, textLimit } = params;
  let replyTokenUsed = params.replyTokenUsed;
  let visibleReplySent = false;

  const richMessages: messagingApi.Message[] = [];
  const quickReplyItems: LineQuickReplyItem[] = lineData.quickReplyItems?.length
    ? lineData.quickReplyItems
    : (lineData.quickReplies ?? []).map((label) => ({
        label,
        action: { type: "command", command: label },
      }));
  const quickReplyLabels = quickReplyItems.map((item) => item.label);
  const hasQuickReplies = quickReplyItems.length > 0;

  if (lineData.flexMessage) {
    richMessages.push(
      createFlexMessage(
        lineData.flexMessage.altText,
        lineData.flexMessage.contents as FlexContainer,
      ),
    );
  }

  if (lineData.templateMessage) {
    const templateMsg = buildTemplateMessageFromPayload(lineData.templateMessage);
    if (templateMsg) {
      richMessages.push(templateMsg);
    }
  }

  if (lineData.location) {
    richMessages.push(createLocationMessage(lineData.location));
  }

  const visibleText = payload.text ? sanitizeAssistantVisibleText(payload.text) : "";
  const processed = visibleText ? processLineMessage(visibleText) : [];

  const markdownMessages = processed.flatMap<messagingApi.FlexMessage | messagingApi.TextMessage>(
    (segment) =>
      segment.type === "flex"
        ? [createFlexMessage(segment.message.altText, segment.message.contents)]
        : chunkLineText(segment, textLimit, chunkMarkdownText).map(({ text }) => ({
            type: "text" as const,
            text,
          })),
  );

  const mediaUrls = resolveSendableOutboundReplyParts(payload).mediaUrls;
  const mediaOpts: Parameters<typeof buildLineMediaMessage>[1] = {
    cfg: params.cfg,
    accountId,
    mediaAccess: params.mediaAccess,
    mediaKind: lineData.mediaKind,
    previewImageUrl: lineData.previewImageUrl,
    durationMs: lineData.durationMs,
    trackingId: lineData.trackingId,
  };
  const mediaMessages: messagingApi.Message[] = [];
  let deliveryError: unknown;
  for (const url of mediaUrls) {
    try {
      mediaMessages.push(await buildLineMediaMessage(url, mediaOpts, to));
    } catch (err) {
      deliveryError ??= err;
    }
  }

  const inlineMarkdown =
    hasQuickReplies && !markdownMessages.some((message) => message.type === "text");
  const textMessages: messagingApi.Message[] = inlineMarkdown ? [] : markdownMessages;
  const richMediaMessages = [
    ...richMessages,
    ...(inlineMarkdown ? markdownMessages : []),
    ...mediaMessages,
  ];
  if (hasQuickReplies && textMessages.length === 0 && richMediaMessages.length === 0) {
    textMessages.push({
      type: "text",
      text: buildLineQuickReplyFallbackText(quickReplyLabels),
    });
  }
  if (hasQuickReplies) {
    const targetMessages = textMessages.length > 0 ? textMessages : richMediaMessages;
    const lastIndex = targetMessages.length - 1;
    const target = expectDefined(targetMessages[lastIndex], "last LINE auto-reply message");
    targetMessages[lastIndex] = {
      ...target,
      quickReply: createLineQuickReply(quickReplyItems),
    };
  }

  const ordered = hasQuickReplies
    ? [...richMediaMessages, ...textMessages]
    : [...textMessages, ...richMediaMessages];
  const replyQuoteToken = resolveLineQuoteToken({
    cfg: params.cfg,
    accountId,
    chatId: to,
    messageId: payload.replyToId,
  });
  if (replyQuoteToken && !ordered.some(canCarryLineQuoteToken)) {
    reportLineQuoteCarrierMissing(to);
  }
  let pending = applyLineQuoteToken(ordered, replyQuoteToken);
  const options = { cfg: params.cfg, accountId };
  try {
    if (pending.length > 0 && replyToken && !replyTokenUsed) {
      const replyBatch = pending.slice(0, 5);
      pending = pending.slice(replyBatch.length);
      replyTokenUsed = true;
      try {
        await replyMessageLine(replyToken, replyBatch, options);
        visibleReplySent = true;
      } catch (error) {
        const action = lineReplyFailureAction(error);
        if (action === "stop") {
          throw error;
        }
        if (action === "push") {
          params.onReplyError?.(error);
          pending = [...replyBatch, ...pending];
        } else {
          deliveryError ??= toLineDeliveryError(error);
          pending = getLineRecoveryText(pending, quickReplyLabels);
        }
      }
    }
    if (pending.length > 0) {
      const pushed = await deliverLinePushBatches({
        messages: pending,
        quickReplyLabels,
        push: (batch) => pushMessagesLine(to, batch, options),
      });
      visibleReplySent = true;
      if (deliveryError !== undefined) {
        const receipt =
          pushed.receipt ?? createMessageReceiptFromOutboundResults({ results: [pushed] });
        deliveryError = createChannelPartialDeliveryError(deliveryError, {
          messageIds: receipt.platformMessageIds,
          receipt,
          visibleReplySent: true,
        });
      }
    }
  } catch (error) {
    if (isChannelPartialDeliveryError(error)) {
      visibleReplySent = true;
      if (deliveryError !== undefined) {
        deliveryError = createChannelPartialDeliveryError(deliveryError, error.deliveryResult);
      }
    }
    deliveryError ??= toLineDeliveryError(error);
  }

  if (deliveryError !== undefined) {
    if (!visibleReplySent) {
      const named = toLineDeliveryError(deliveryError);
      const refusal = await explainLineRefusal({
        error: named,
        cfg: params.cfg,
        accountId,
      });
      throw refusal.reason !== named.message
        ? new Error(refusal.reason, { cause: deliveryError })
        : named;
    }
    return {
      status: "partial",
      replyTokenUsed,
      visibleReplySent: true,
      error: markLineVisibleDeliveryError(deliveryError),
    };
  }

  return { status: "delivered", replyTokenUsed, visibleReplySent };
}
