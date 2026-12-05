import type { InputFile } from "grammy";
import type { InlineKeyboardMarkup, Message, MessageEntity } from "grammy/types";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createChannelApiRetryRunner } from "openclaw/plugin-sdk/retry-runtime";
import { logVerbose, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { runAuthorizedTelegramRequest } from "./account-throttler.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  isTelegramSkippableChunkSendError,
  mergeTelegramPartialDeliveryError,
} from "./chunk-delivery.js";
import { rethrowTelegramSendError, isSafeToRetrySendError } from "./network-errors.js";
import {
  sendTelegramCaptionedMediaWithFallback,
  type TelegramOutboundMediaSender,
} from "./outbound-media.js";
import {
  getTelegramNativeQuoteReplyMessageId,
  withTelegramNativeQuoteFallback,
  isTelegramQuoteParamError,
} from "./reply-parameters.js";
import {
  removeTelegramRichNativeQuoteParam,
  toTelegramRichMessageContextParams,
} from "./rich-message.js";
import { isTelegramEmptyContentError, isTelegramHtmlParseError } from "./rich-plain-fallback.js";
import { resolveTelegramMessageIdOrThrow, type TelegramApi } from "./send-context.js";
import {
  isTelegramPhotoLimitError,
  isTelegramVoiceMessagesForbiddenError,
} from "./send-error-predicates.js";
import {
  sendTelegramTextPageParts,
  type TelegramTextDeliveryPage,
} from "./telegram-text-delivery.js";

type PreparedRequest = <T>(
  send: () => Promise<T>,
  label: string,
  options?: {
    shouldLog?: (error: unknown) => boolean;
  },
) => Promise<T>;

export function createTelegramReplyRequest(runtime: RuntimeEnv): PreparedRequest {
  const retry = createChannelApiRetryRunner({
    shouldRetry: isSafeToRetrySendError,
    strictShouldRetry: true,
  });
  return (send, operation, options) =>
    withTelegramApiErrorLogging({
      operation,
      runtime,
      shouldLog: options?.shouldLog,
      fn: () => retry(send, operation),
    }).catch(rethrowTelegramSendError);
}

export type TelegramPreparedSendPart = {
  result: Message;
  acceptedParams: Record<string, unknown>;
  plainText: string;
  fallbackRemaining?: number;
};

type TextFallback = { index: number; count: number };
type AcceptedPart = TelegramPreparedSendPart & { messageId: number; hasInlineKeyboard: boolean };
type ObservePart = (part: AcceptedPart) => Promise<void>;
type PartialDeliveryResult = Omit<
  Parameters<typeof mergeTelegramPartialDeliveryError>[1],
  "messageIds" | "visibleReplySent"
>;
type AcceptOptions = {
  partialDeliveryResult?: () => PartialDeliveryResult;
  start?: number;
  mediaUrls?: readonly string[];
};
type Tracking = {
  invalidate: () => void;
  onRejected: (error: unknown) => void;
  onSilentSkip?: (error: unknown) => void;
  partialDeliveryResult?: () => PartialDeliveryResult;
};

export function createTelegramPreparedSender(config: {
  api: TelegramApi;
  chatId: string;
  request: PreparedRequest;
  warn: (message: string) => void;
  beforeSend?: () => Promise<void>;
  assertPlatformSendAuthorized?: () => void;
  onMediaAccepted?: (mediaUrls: readonly string[]) => void;
}) {
  const parts: AcceptedPart[] = [];
  const fail = (error: unknown, start = 0, details?: PartialDeliveryResult): never => {
    if (parts.length === start) {
      throw error;
    }
    throw mergeTelegramPartialDeliveryError(error, {
      ...details,
      messageIds: parts.slice(start).map((part) => String(part.messageId)),
      visibleReplySent: true,
    });
  };
  const recordAcceptance = (part: TelegramPreparedSendPart) => {
    const accepted = {
      ...part,
      messageId: resolveTelegramMessageIdOrThrow(part.result, "send"),
      hasInlineKeyboard: Boolean(part.acceptedParams.reply_markup),
    };
    // One ledger owns provider acceptance. Receipt/cache/projection observers are
    // fallible and cannot retroactively turn an accepted part into a rejection.
    parts.push(accepted);
    return accepted;
  };
  const acceptMany = async (
    delivered: readonly TelegramPreparedSendPart[],
    observe: ObservePart,
    options: AcceptOptions = {},
  ) => {
    // One album request accepts every returned message at once. Record all IDs
    // before any receipt/cache observer can fail, preventing a replay of its tail.
    const accepted = delivered.map(recordAcceptance);
    try {
      if (options.mediaUrls && options.mediaUrls.length === accepted.length) {
        config.onMediaAccepted?.(options.mediaUrls);
      }
      for (const part of accepted) {
        await observe(part);
      }
    } catch (error) {
      fail(error, options.start ?? 0, options.partialDeliveryResult?.());
    }
  };
  const accept = (part: TelegramPreparedSendPart, observe: ObservePart, options?: AcceptOptions) =>
    acceptMany([part], observe, options);
  const request = <T>(
    label: string,
    requestParams: Record<string, unknown>,
    send: (effective: Record<string, unknown>) => Promise<T>,
    options?: {
      rich?: boolean;
      shouldLog?: (error: unknown) => boolean;
    },
  ) =>
    withTelegramNativeQuoteFallback({
      label,
      requestParams,
      ...(options?.rich ? { removeNativeQuoteParam: removeTelegramRichNativeQuoteParam } : {}),
      request: (effective, operation) =>
        config.request(
          () => {
            config.assertPlatformSendAuthorized?.();
            return runAuthorizedTelegramRequest(config.assertPlatformSendAuthorized, () =>
              send(effective),
            );
          },
          operation,
          {
            shouldLog: (error) =>
              (options?.shouldLog?.(error) ?? true) &&
              !(
                getTelegramNativeQuoteReplyMessageId(effective) && isTelegramQuoteParamError(error)
              ),
          },
        ),
    });

  const sendText = async (params: {
    pages: readonly TelegramTextDeliveryPage[];
    context: string;
    preparePage: (
      index: number,
      acceptedPages: number,
    ) => {
      requestParams: (
        fallback?: TextFallback,
      ) => Record<string, unknown> & { reply_markup?: InlineKeyboardMarkup };
      delivered?: () => void;
    };
    observe: ObservePart;
    tracking: Tracking;
    /** Durable text drains definite rejected fallback parts; direct replies stop that page. */
    drainFallback?: boolean;
    stopOnRejectedPage?: (error: unknown) => void;
  }) => {
    const start = parts.length;
    let firstRejectedError: unknown;
    let firstSilentSkipError: unknown;
    const reject = (error: unknown) => {
      if (params.stopOnRejectedPage) {
        params.stopOnRejectedPage(error);
        fail(error, start, params.tracking.partialDeliveryResult?.());
      }
      if (isTelegramEmptyContentError(error)) {
        firstSilentSkipError ??= error;
        params.tracking.onSilentSkip?.(error);
        return;
      }
      if (!isTelegramSkippableChunkSendError(error)) {
        fail(error, start, params.tracking.partialDeliveryResult?.());
      }
      firstRejectedError ??= error;
      params.tracking.invalidate();
      params.tracking.onRejected(error);
    };
    let acceptedPages = 0;
    for (const [index, page] of params.pages.entries()) {
      let prepared: ReturnType<typeof params.preparePage>;
      try {
        await config.beforeSend?.();
        prepared = params.preparePage(index, acceptedPages);
      } catch (error) {
        reject(error);
        continue;
      }
      const sendPlainOrHtml = async (
        text: string,
        html: boolean,
        fallback?: TextFallback,
        label = "sendMessage",
        entities?: MessageEntity[],
      ) => {
        const requestParams: Record<string, unknown> = {
          ...prepared.requestParams(fallback),
          ...(html ? { parse_mode: "HTML" as const } : {}),
          ...(entities?.length ? { entities } : {}),
        };
        try {
          return await request(
            label,
            requestParams,
            (effective) =>
              Object.keys(effective).length
                ? config.api.sendMessage(config.chatId, text, effective)
                : config.api.sendMessage(config.chatId, text),
            {
              shouldLog: (error) =>
                !isTelegramHtmlParseError(error) && !isTelegramEmptyContentError(error),
            },
          );
        } catch (error) {
          if (!fallback || !params.drainFallback) {
            throw error;
          }
          // Keep the producer alive for a definite rejected plain part. A
          // rejected next() would close its generator and lose the remaining tail.
          reject(error);
          return undefined;
        }
      };
      const iterator = sendTelegramTextPageParts({
        page,
        context: params.context,
        warn: config.warn,
        sender: {
          sendPlain: (text, fallback, label, entities) =>
            sendPlainOrHtml(text, false, fallback, label, entities),
          sendHtml: (text) => sendPlainOrHtml(text, true),
          sendRich: async (richMessage) => {
            const rawParams = prepared.requestParams();
            const markup = rawParams.reply_markup ? { reply_markup: rawParams.reply_markup } : {};
            const sent = await request(
              "sendRichMessage",
              toTelegramRichMessageContextParams(rawParams),
              (effective) =>
                config.api.raw.sendRichMessage({
                  chat_id: config.chatId,
                  rich_message: richMessage,
                  ...effective,
                  ...markup,
                }),
              { rich: true },
            );
            // Quote fallback rewrites context only. Keep the prepared keyboard
            // on both physical attempts and record the fields actually accepted.
            return {
              ...sent,
              acceptedParams: { ...sent.acceptedParams, ...markup },
            };
          },
        },
      });
      try {
        while (true) {
          let next;
          try {
            next = await iterator.next();
          } catch (error) {
            reject(error);
            break;
          }
          if (next.done) {
            acceptedPages += 1;
            prepared.delivered?.();
            break;
          }
          if (next.value.result) {
            const part = {
              ...next.value.result,
              plainText: next.value.page.plainText,
              ...(next.value.fallbackRemaining
                ? { fallbackRemaining: next.value.fallbackRemaining }
                : {}),
            };
            await accept(part, params.observe, {
              partialDeliveryResult: params.tracking.partialDeliveryResult,
              start,
            });
          }
        }
      } finally {
        // This producer has no I/O in finalization; return only closes suspended
        // iteration, so an observer failure cannot publish another fallback part.
        await iterator.return(undefined);
      }
    }
    if (firstRejectedError !== undefined) {
      fail(firstRejectedError, start, params.tracking.partialDeliveryResult?.());
    }
    if (parts.length === start && firstSilentSkipError !== undefined) {
      fail(firstSilentSkipError, start);
    }
    return parts[start]?.messageId;
  };

  type CaptionedMediaParams = {
    requestParams: Record<string, unknown>;
    plainCaption?: string;
  };
  const sendCaptioned = async <T>(
    params: CaptionedMediaParams,
    sender: Omit<TelegramOutboundMediaSender, "send"> & {
      send: (effectiveParams: Record<string, unknown>) => Promise<T>;
    },
  ) => {
    await config.beforeSend?.();
    return sendTelegramCaptionedMediaWithFallback({
      operation: sender.operation,
      requestParams: params.requestParams,
      plainCaption: params.plainCaption,
      shouldLog: (error) =>
        sender.label === "photo"
          ? !isTelegramPhotoLimitError(error)
          : sender.label !== "voice" || !isTelegramVoiceMessagesForbiddenError(error),
      send: (requestParams, shouldLog) =>
        request(sender.operation, requestParams, sender.send, { shouldLog }),
    });
  };
  const sendMedia = async (
    params: CaptionedMediaParams & {
      sender: TelegramOutboundMediaSender;
      documentSender?: TelegramOutboundMediaSender;
    },
  ) => {
    let sender = params.sender;
    let delivery;
    try {
      delivery = await sendCaptioned(params, sender);
    } catch (error) {
      if (sender.label !== "photo" || !isTelegramPhotoLimitError(error)) {
        throw error;
      }
      logVerbose(
        `telegram sendPhoto exceeded photo limits; retrying as document: ${formatErrorMessage(error)}`,
      );
      sender = params.documentSender ?? sender;
      delivery = await sendCaptioned(params, sender);
    }
    return {
      ...delivery.result,
      plainText: delivery.deliveredCaption ?? "",
      captionRemoved: delivery.captionRemoved,
      sender,
    };
  };
  const sendPhotoAlbum = async (params: CaptionedMediaParams & { files: readonly InputFile[] }) => {
    const delivery = await sendCaptioned(params, {
      operation: "sendMediaGroup",
      label: "photo",
      send: (effective) => {
        const { caption, parse_mode, ...groupParams } = effective;
        return config.api.sendMediaGroup(
          config.chatId,
          params.files.map((media, index) => ({
            type: "photo" as const,
            media,
            ...(index === 0 && typeof caption === "string" ? { caption } : {}),
            ...(index === 0 && parse_mode === "HTML" ? { parse_mode: "HTML" as const } : {}),
          })),
          groupParams,
        );
      },
    });
    const prepared = delivery.result.result.map((result, index): TelegramPreparedSendPart => ({
      result,
      acceptedParams: delivery.result.acceptedParams,
      plainText: index === 0 ? (delivery.deliveredCaption ?? "") : "",
    }));
    const [first, ...remaining] = prepared;
    if (!first) {
      throw new Error("Telegram sendMediaGroup returned no messages");
    }
    return {
      parts: [first, ...remaining] satisfies [
        TelegramPreparedSendPart,
        ...TelegramPreparedSendPart[],
      ],
      ...(delivery.captionRemoved ? { captionRemoved: true as const } : {}),
    };
  };
  return { parts, accept, acceptMany, fail, sendText, sendMedia, sendPhotoAlbum };
}

export type TelegramPreparedSender = ReturnType<typeof createTelegramPreparedSender>;
