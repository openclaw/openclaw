import type { messagingApi } from "@line/bot-sdk";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { chunkMarkdownText, type ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { classifyTransientNetworkErrorCode } from "openclaw/plugin-sdk/retry-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import type { FlexContainer } from "./flex-templates/types.js";
import { chunkLineText, processLineMessage } from "./markdown-to-line.js";
import { buildLineMediaMessage } from "./outbound-media.js";
import { buildLineQuickReplyFallbackText } from "./quick-reply-fallback.js";
import {
  applyLineQuoteToken,
  canCarryLineQuoteToken,
  reportLineQuoteCarrierMissing,
  resolveLineQuoteToken,
} from "./quote-tokens.js";
import { createLineQuickReply } from "./rich-messages.js";
import {
  explainLineRefusal,
  findLineHttpError,
  resolveLineNonDispatchRetryable,
} from "./send-retry.js";
import { pushMessagesLine, replyMessageLine } from "./send.js";
import {
  buildTemplateMessageFromPayload,
  createFlexMessage,
  createLocationMessage,
} from "./template-messages.js";
import { resolveLineTextLimit } from "./text-limit.js";
import type { LineChannelData, LineQuickReplyItem } from "./types.js";

type LineAutoReplyDeliveryResult =
  | { status: "delivered"; replyTokenUsed: boolean; visibleReplySent: boolean }
  | { status: "partial"; replyTokenUsed: boolean; visibleReplySent: true; error: Error };

function toLineDeliveryError(error: unknown): Error {
  return error instanceof Error ? error : new Error("LINE message send failed", { cause: error });
}

function canFallbackAfterLineReplyFailure(error: unknown): boolean {
  const httpError = findLineHttpError(error);
  if (httpError) {
    return httpError.status >= 400 && httpError.status < 500 && httpError.status !== 408;
  }

  const candidates = collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
  ]);
  if (
    candidates.some(
      (candidate) =>
        readErrorName(candidate) === "AbortError" ||
        classifyTransientNetworkErrorCode(extractErrorCode(candidate)) === "ambiguous",
    )
  ) {
    return false;
  }
  if (
    candidates.some(
      (candidate) =>
        classifyTransientNetworkErrorCode(extractErrorCode(candidate)) === "pre-connect",
    )
  ) {
    return true;
  }

  return !candidates.some(
    (candidate) => candidate instanceof TypeError && candidate.message === "fetch failed",
  );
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
  onReplyError?: (err: unknown) => void;
}): Promise<LineAutoReplyDeliveryResult> {
  const { payload, lineData, replyToken, accountId, to } = params;
  const textLimit = resolveLineTextLimit(params);
  let replyTokenUsed = params.replyTokenUsed;
  let visibleReplySent = false;

  const sendVisible = async <T>(send: () => Promise<T>): Promise<T> => {
    try {
      const result = await send();
      visibleReplySent = true;
      return result;
    } catch (error) {
      if (isChannelPartialDeliveryError(error)) {
        visibleReplySent = true;
      }
      if (visibleReplySent) {
        throw markLineVisibleDeliveryError(error);
      }
      throw error;
    }
  };
  const replyVisible: typeof replyMessageLine = (...args) =>
    sendVisible(() => replyMessageLine(...args));
  const failedPushSegments = new WeakMap<
    object,
    {
      allowFailedBatchTextRecovery: boolean;
      failedBatch: messagingApi.Message[];
      unattemptedTail: messagingApi.Message[];
    }
  >();
  const pushLineMessages = async (
    messages: readonly messagingApi.Message[],
    allowFailedBatchTextRecovery: boolean,
    externalTail: messagingApi.Message[] = [],
  ): Promise<void> => {
    for (let i = 0; i < messages.length; i += 5) {
      const batch = messages.slice(i, i + 5);
      try {
        await sendVisible(() =>
          pushMessagesLine(to, batch, {
            cfg: params.cfg,
            accountId,
          }),
        );
      } catch (error) {
        if (!isChannelPartialDeliveryError(error) && typeof error === "object" && error !== null) {
          failedPushSegments.set(error, {
            allowFailedBatchTextRecovery,
            failedBatch: batch,
            unattemptedTail: [...messages.slice(i + batch.length), ...externalTail],
          });
        }
        throw error;
      }
    }
  };

  const sendLineMessages = async (
    messages: readonly messagingApi.Message[],
    allowReplyToken: boolean,
  ): Promise<void> => {
    if (messages.length === 0) {
      return;
    }

    let remaining = messages;
    if (allowReplyToken && replyToken && !replyTokenUsed) {
      const replyBatch = remaining.slice(0, 5);
      try {
        await replyVisible(replyToken, replyBatch, {
          cfg: params.cfg,
          accountId,
        });
      } catch (err) {
        if (isChannelPartialDeliveryError(err) || !canFallbackAfterLineReplyFailure(err)) {
          throw err;
        }
        params.onReplyError?.(err);
        await pushLineMessages(
          replyBatch,
          findLineHttpError(err)?.status === 400,
          remaining.slice(replyBatch.length),
        );
      } finally {
        replyTokenUsed = true;
      }
      remaining = remaining.slice(replyBatch.length);
    }

    if (remaining.length > 0) {
      await pushLineMessages(remaining, true);
    }
  };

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
  const messages = applyLineQuoteToken(ordered, replyQuoteToken);
  try {
    await sendLineMessages(messages, true);
  } catch (err) {
    deliveryError ??= err;
    const failedSegment =
      typeof err === "object" && err !== null ? failedPushSegments.get(err) : undefined;
    const httpError = findLineHttpError(err);
    const retryCandidates = failedSegment
      ? [
          ...(failedSegment.allowFailedBatchTextRecovery ? failedSegment.failedBatch : []),
          ...failedSegment.unattemptedTail,
        ]
      : [];
    const retryTextMessages = retryCandidates.filter((message) => message.type === "text");
    const quickRepliesNeedCarrier =
      hasQuickReplies && retryCandidates.some((message) => "quickReply" in message);
    const retryMessages =
      retryTextMessages.length > 0
        ? retryTextMessages
        : quickRepliesNeedCarrier
          ? [
              {
                type: "text" as const,
                text: buildLineQuickReplyFallbackText(quickReplyLabels),
                quickReply: createLineQuickReply(quickReplyItems),
              },
            ]
          : [];
    const canRetryTextOnly =
      retryMessages.length > 0 &&
      failedSegment?.failedBatch.some((message) => message.type !== "text") &&
      httpError?.status === 400 &&
      resolveLineNonDispatchRetryable(err) !== undefined;
    if (canRetryTextOnly) {
      const lastRetryMessage = retryMessages.at(-1);
      if (quickRepliesNeedCarrier && lastRetryMessage && !lastRetryMessage.quickReply) {
        lastRetryMessage.quickReply = createLineQuickReply(quickReplyItems);
      }
      try {
        await sendLineMessages(retryMessages, false);
      } catch {}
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
      replyTokenUsed,
      visibleReplySent: true,
      error: markLineVisibleDeliveryError(deliveryError),
    };
  }

  return { status: "delivered", replyTokenUsed, visibleReplySent };
}
