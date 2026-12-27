import type { Bot } from "grammy";
import type { InlineKeyboardMarkup, Message, MessageEntity } from "grammy/types";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { isTelegramMessageNotModifiedError } from "./network-errors.js";
import { withTelegramNativeQuoteFallback } from "./reply-parameters.js";
import {
  removeTelegramRichNativeQuoteParam,
  type TelegramInputRichMessage,
} from "./rich-message.js";
import { warnTelegramRichBlocksDegradations } from "./rich-plain-fallback.js";
import {
  sendTelegramTextPageParts,
  type TelegramTextDeliveryPage,
} from "./telegram-text-delivery.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./text-chunk-limit.js";

export type TelegramDraftPreview = {
  text: string;
  silent?: boolean;
  complete?: true;
  linkPreview?: false;
  parseMode?: "HTML";
  richMessage?: TelegramInputRichMessage;
  markdownSource?: {
    text: string;
    tableMode?: MarkdownTableMode;
  };
};

export type TelegramDraftMessageSnapshot = {
  text: string;
  sourceText: string;
  sourceTextMode?: "html" | "markdown";
  clippedFrom?: { sourceText: string; plainText?: string };
  replyToMessageId?: number;
};

function toDraftSnapshot(page: TelegramTextDeliveryPage): TelegramDraftMessageSnapshot {
  return {
    text: page.plainText,
    sourceText: page.sourceText,
    sourceTextMode: page.sourceTextMode,
  };
}

async function deliverDraftPage<T>(params: {
  page: TelegramTextDeliveryPage;
  context: string;
  warn?: (message: string) => void;
  /** A live preview replaces one visible message; its plain fallback stays one bounded send. */
  previewFallback?: boolean;
  send: (
    content: Pick<TelegramDraftPreview, "text" | "parseMode" | "richMessage"> & {
      entities?: MessageEntity[];
    },
  ) => Promise<T>;
  request?: <R>(send: () => Promise<R>) => Promise<R>;
}) {
  const { page } = params;
  if (page.richMessage) {
    warnTelegramRichBlocksDegradations({
      context: params.context,
      reasons: page.degradationReasons ?? [],
      warn: (message) => params.warn?.(message),
    });
  }
  const send = async () => {
    const parts = sendTelegramTextPageParts({
      // Report degradation before request admission only.
      page: { ...page, degradationReasons: undefined },
      html: page.sourceTextMode === "html",
      context: params.context,
      warn: (message) => params.warn?.(message),
      fallbackLimit: params.previewFallback ? TELEGRAM_TEXT_CHUNK_LIMIT : Number.MAX_SAFE_INTEGER,
      sender: {
        sendPlain: (text, _fallback, _label, entities) =>
          params.send({ text, ...(entities?.length ? { entities } : {}) }),
        sendHtml: (text) => params.send({ text, parseMode: "HTML" }),
        sendRich: (richMessage) => params.send({ text: page.plainText, richMessage }),
      },
    });
    // A draft owns one message. Leave any further plain parts for final delivery.
    for await (const part of parts) {
      return { message: part.result, snapshot: toDraftSnapshot(part.page) };
    }
    throw new Error("Telegram draft produced no message");
  };
  return await (params.request ? params.request(send) : send());
}

export async function editTelegramDraftMessage(params: {
  api: Bot["api"];
  chatId: Parameters<Bot["api"]["editMessageText"]>[0];
  messageId: number;
  page: TelegramTextDeliveryPage;
  linkPreviewParams: NonNullable<Parameters<Bot["api"]["editMessageText"]>[3]>;
  replyMarkup?: InlineKeyboardMarkup;
  assertCurrent: () => void;
  request: <T>(send: () => Promise<T>) => Promise<T>;
  warn?: (message: string) => void;
  previewFallback?: boolean;
}): Promise<TelegramDraftMessageSnapshot> {
  const markup = params.replyMarkup ? { reply_markup: params.replyMarkup } : {};
  const delivery = await deliverDraftPage<unknown>({
    page: params.page,
    context: "stream preview edit",
    warn: params.warn,
    request: params.request,
    previewFallback: params.previewFallback,
    send: async ({ text, parseMode, richMessage, entities }) => {
      // Fallback can run after the original message was retired.
      params.assertCurrent();
      try {
        if (richMessage) {
          return await params.api.raw.editMessageText({
            chat_id: params.chatId,
            message_id: params.messageId,
            rich_message: richMessage,
            ...markup,
          });
        }
        const other = {
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(entities?.length ? { entities } : {}),
          ...params.linkPreviewParams,
          ...markup,
        };
        return Object.keys(other).length > 0
          ? await params.api.editMessageText(params.chatId, params.messageId, text, other)
          : await params.api.editMessageText(params.chatId, params.messageId, text);
      } catch (error) {
        // An unchanged edit confirms this part, which may be shorter than the rich page.
        if (!isTelegramMessageNotModifiedError(error)) {
          throw error;
        }
        return true;
      }
    },
  });
  return delivery.snapshot;
}

export async function sendTelegramDraftMessage(params: {
  api: Bot["api"];
  chatId: Parameters<Bot["api"]["sendMessage"]>[0];
  page: TelegramTextDeliveryPage;
  sendMessageParams: Record<string, unknown>;
  linkPreviewParams: Record<string, unknown>;
  assertCurrentSend: (plainText: string) => void;
  warn?: (message: string) => void;
  previewFallback?: boolean;
}) {
  const { chatId, linkPreviewParams, page, assertCurrentSend } = params;
  const sendPlannedMessage = (sendMessageParams: Record<string, unknown>) =>
    deliverDraftPage<Message>({
      page,
      context: "stream preview",
      warn: params.warn,
      previewFallback: params.previewFallback,
      send: ({ text, parseMode, richMessage, entities }) => {
        assertCurrentSend(parseMode ? page.plainText : text);
        return richMessage
          ? params.api.raw.sendRichMessage({
              chat_id: chatId,
              rich_message: richMessage,
              ...sendMessageParams,
            })
          : params.api.sendMessage(chatId, text, {
              ...(parseMode ? { parse_mode: parseMode } : {}),
              ...(entities?.length ? { entities } : {}),
              ...sendMessageParams,
              ...linkPreviewParams,
            });
      },
    });
  const delivery = await withTelegramNativeQuoteFallback({
    label: "stream-preview",
    requestParams: params.sendMessageParams,
    ...(params.page.richMessage
      ? { removeNativeQuoteParam: removeTelegramRichNativeQuoteParam }
      : {}),
    request: sendPlannedMessage,
  });
  return delivery.result;
}
