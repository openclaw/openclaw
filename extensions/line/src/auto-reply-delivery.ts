import type { messagingApi } from "@line/bot-sdk";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { chunkText, type ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import type { FlexContainer } from "./flex-templates/types.js";
import { chunkLineText, processLineMessage } from "./markdown-to-line.js";
import { buildLineMediaMessage } from "./outbound-media.js";
import { deliverLinePushBatches } from "./push-recovery.js";
import { buildLineQuickReplyFallbackMessages } from "./quick-reply-fallback.js";
import { applyLineQuoteToken, resolveLineQuoteToken } from "./quote-tokens.js";
import { createLineQuickReply } from "./rich-messages.js";
import { explainLineRefusal } from "./send-retry.js";
import { pushMessagesLine, replyMessageLine } from "./send.js";
import {
  buildTemplateMessageFromPayload,
  createFlexMessage,
  createLocationMessage,
} from "./template-messages.js";
import { resolveLineTextLimit } from "./text-limit.js";
import type { LineChannelData, LineQuickReplyItem } from "./types.js";

type LineAutoReplyDeliveryResult =
  | { status: "delivered"; visibleReplySent: boolean }
  | { status: "partial"; visibleReplySent: true; error: Error };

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
  claimReplyToken?: () => string | undefined;
  accountId?: string;
  cfg: OpenClawConfig;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
}): Promise<LineAutoReplyDeliveryResult> {
  const { payload, lineData, accountId, to } = params;
  const textLimit = resolveLineTextLimit(params);
  let visibleReplySent = false;

  const richMessages: messagingApi.Message[] = [];
  const quickReplyItems: LineQuickReplyItem[] = lineData.quickReplyItems?.length
    ? lineData.quickReplyItems
    : (lineData.quickReplies ?? []).map((label) => ({
        label,
        action: { type: "command", command: label },
      }));
  const quickReply = quickReplyItems.length ? createLineQuickReply(quickReplyItems) : undefined;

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

  const location = lineData.location ? createLocationMessage(lineData.location) : undefined;
  if (location) {
    richMessages.push(location);
  }

  const visibleText = payload.text ? sanitizeAssistantVisibleText(payload.text) : "";
  const processed = visibleText ? processLineMessage(visibleText) : [];

  const markdownMessages = processed.flatMap<messagingApi.FlexMessage | messagingApi.TextMessage>(
    (segment) =>
      segment.type === "flex"
        ? [createFlexMessage(segment.message.altText, segment.message.contents)]
        : chunkLineText(segment, textLimit, chunkText).map(({ text }) => ({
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
  let deliveryError: Error | undefined;
  for (const url of mediaUrls) {
    try {
      mediaMessages.push(await buildLineMediaMessage(url, mediaOpts, to));
    } catch (err) {
      deliveryError ??= toLineDeliveryError(err);
    }
  }

  const inlineMarkdown = quickReply && !markdownMessages.some((message) => message.type === "text");
  const textMessages: messagingApi.Message[] = inlineMarkdown ? [] : markdownMessages;
  const richMediaMessages = [
    ...richMessages,
    ...(inlineMarkdown ? markdownMessages : []),
    ...mediaMessages,
  ];
  if (quickReply && textMessages.length === 0 && richMediaMessages.length === 0) {
    textMessages.push(...buildLineQuickReplyFallbackMessages(quickReply, textLimit));
  }
  if (quickReply) {
    const targetMessages = textMessages.length > 0 ? textMessages : richMediaMessages;
    const lastIndex = targetMessages.length - 1;
    const target = expectDefined(targetMessages[lastIndex], "last LINE auto-reply message");
    target.quickReply = quickReply;
  }

  const ordered = quickReply
    ? [...richMediaMessages, ...textMessages]
    : [...textMessages, ...richMediaMessages];
  const replyQuoteToken = resolveLineQuoteToken({
    cfg: params.cfg,
    accountId,
    chatId: to,
    messageId: payload.replyToId,
  });
  const messages = applyLineQuoteToken(ordered, replyQuoteToken, {
    chatId: to,
    media: mediaMessages,
    location,
  });
  const options = { cfg: params.cfg, accountId };
  if (messages.length > 0) {
    try {
      await deliverLinePushBatches({
        messages,
        textLimit,
        preparationError: deliveryError,
        claimReplyToken: params.claimReplyToken,
        reply: async (token, batch) => ({
          ...(await replyMessageLine(token, batch, options)),
          chatId: to,
        }),
        push: (batch) => pushMessagesLine(to, batch, options),
      });
      visibleReplySent = true;
    } catch (error) {
      visibleReplySent = isChannelPartialDeliveryError(error);
      deliveryError = (!visibleReplySent && deliveryError) || toLineDeliveryError(error);
    }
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
      visibleReplySent: true,
      error: markLineVisibleDeliveryError(deliveryError),
    };
  }

  return { status: "delivered", visibleReplySent };
}
