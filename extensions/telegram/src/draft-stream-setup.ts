import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import { resolveTelegramGroupPreviewIntervalMs } from "./account-throttler.js";
import { buildTelegramThreadParams, type TelegramThreadSpec } from "./bot/helpers.js";
import type { TelegramNativeQuoteCandidate } from "./bot/native-quote.js";
import type { TelegramDraftPreview } from "./draft-stream-message.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./outbound-adapter.js";
import { normalizeTelegramReplyToMessageId } from "./outbound-params.js";
import { buildTelegramThreadReplyParams } from "./reply-parameters.js";
import { TELEGRAM_RICH_TEXT_LIMIT } from "./rich-message.js";
const DEFAULT_THROTTLE_MS = 1000;

type RetainedTelegramDraftPage = {
  messageId: number;
  textSnapshot: string;
  visibleSinceMs?: number;
};

export type TelegramDraftStreamParams = {
  api: Bot["api"];
  chatId: Parameters<Bot["api"]["sendMessage"]>[0];
  maxChars?: number;
  thread?: TelegramThreadSpec | null;
  replyToMessageId?: number;
  replyToMode?: ReplyToMode;
  replyQuote?: TelegramNativeQuoteCandidate;
  richMessages?: boolean;
  throttleMs?: number;
  /**
   * When false, suppress Telegram link previews on the streamed draft. Rich
   * messages express this as `skip_entity_detection` at render time instead.
   */
  linkPreview?: boolean;
  /** Minimum chars before sending first message (debounce for push notifications) */
  minInitialChars?: number;
  /** Optional preview renderer (e.g. markdown -> HTML + parse mode). */
  renderText?: (text: string) => TelegramDraftPreview;
  /** Called when a completed page remains visible after the stream advances. */
  onRetainedPage?: (page: RetainedTelegramDraftPage) => void;
  /** Validates Telegram's response before another preview message can be sent. */
  validateProviderMessage?: (message: Message) => Promise<void> | void;
  /** Called with Telegram's response after a new preview message becomes durable. */
  onProviderMessage?: (message: Message) => Promise<void> | void;
  warn?: (message: string) => void;
};

export function prepareTelegramDraftStream(params: TelegramDraftStreamParams) {
  const richMessages = params.richMessages === true;
  const transportLimit = richMessages ? TELEGRAM_RICH_TEXT_LIMIT : TELEGRAM_TEXT_CHUNK_LIMIT;
  const maxChars = Math.min(params.maxChars ?? transportLimit, transportLimit);
  const throttleMs = Math.max(
    250,
    params.throttleMs ??
      resolveTelegramGroupPreviewIntervalMs(params.chatId) ??
      DEFAULT_THROTTLE_MS,
  );
  const minInitialChars = params.minInitialChars;
  const chatId = params.chatId;
  const threadParams = buildTelegramThreadParams(params.thread);
  const replyToMessageId = normalizeTelegramReplyToMessageId(params.replyToMessageId);
  const initialSendMessageParams = {
    ...threadParams,
    ...buildTelegramThreadReplyParams({
      replyToMessageId,
      replyQuoteMessageId: replyToMessageId,
      replyQuoteText: params.replyQuote?.text,
      replyQuotePosition: params.replyQuote?.position,
      replyQuoteEntities: params.replyQuote?.entities,
      nativeReply: true,
    }),
  };
  const consumesReplyTarget =
    replyToMessageId != null &&
    params.replyToMode !== undefined &&
    isSingleUseReplyToMode(params.replyToMode);
  return {
    richMessages,
    maxChars,
    throttleMs,
    minInitialChars,
    chatId,
    threadParams,
    replyToMessageId,
    initialSendMessageParams,
    consumesReplyTarget,
  };
}
