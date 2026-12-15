import {
  isChannelPartialDeliveryError,
  type ChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import type { MarkdownTableMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { renderTelegramHtmlText } from "./format.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import type { TelegramOutboundPromptContextMessage as TelegramMessageLike } from "./outbound-message-context.js";
import type { TelegramRichMessageContextParams } from "./rich-message.js";
import { isTelegramEmptyContentError } from "./rich-plain-fallback.js";
import {
  resolveAcceptedReplyToMessageId,
  sendLogger,
  type TelegramApi,
  type TelegramThreadScopedParams,
} from "./send-context.js";
import type { TelegramSendOpts, TelegramSendResult } from "./send-message-types.js";
import type { reportTelegramProviderDelivery } from "./send-outbound.js";
import type { TelegramPreparedSender } from "./send-prepared.js";
import { recordSentMessage } from "./sent-message-cache.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";
import { resolveTelegramTextChunkLimit } from "./text-chunk-limit.js";

export type TelegramDeliveryReporter = (
  params: Omit<
    Parameters<typeof reportTelegramProviderDelivery>[0],
    "successfulSendThread" | "onDeliveryResult"
  >,
) => Promise<TelegramSendResult>;

type SendTextOptions = {
  mediaProgress?: ChannelPartialDeliveryError["deliveryResult"]["mediaProgress"];
  replyToAlreadyUsed?: boolean;
  beforeFirstAccepted?: () => Promise<void>;
};

export function createTelegramTextSender(config: {
  cfg: OpenClawConfig;
  ownerAgentId: string;
  account: ResolvedTelegramAccount;
  api: TelegramApi;
  chatId: string;
  opts: TelegramSendOpts;
  replyMarkup: ReturnType<typeof buildInlineKeyboard>;
  reportDelivery: TelegramDeliveryReporter;
  recordDeliveredPromptContext: (
    params: Omit<
      Parameters<typeof recordOutboundMessageForPromptContext>[0],
      "cfg" | "account" | "botUserId" | "chatId" | "promptContextProjection"
    >,
    finalPart: boolean,
  ) => Promise<void>;
  singleUseReplyTo: boolean;
  buildThreadParams: (includeReplyTo: boolean) => Record<string, unknown>;
  pendingMessageEffectParams: () => Record<string, unknown> | undefined;
  sender: TelegramPreparedSender;
  textMode: "markdown" | "html";
  tableMode: MarkdownTableMode;
  useRichMessages: boolean;
}) {
  const {
    cfg,
    ownerAgentId,
    account,
    api,
    chatId,
    opts,
    replyMarkup,
    reportDelivery,
    recordDeliveredPromptContext,
    singleUseReplyTo,
    buildThreadParams,
    pendingMessageEffectParams,
    sender,
    textMode,
    tableMode,
    useRichMessages,
  } = config;

  const linkPreview = opts.linkPreview ?? account.config.linkPreview;
  const linkPreviewOptions = linkPreview === false ? { is_disabled: true } : undefined;

  return async (
    rawText: string,
    context: string,
    options: SendTextOptions = {},
  ): Promise<TelegramSendResult> => {
    type PendingChunk = {
      result: TelegramMessageLike;
      messageId: number;
      acceptedParams?: TelegramThreadScopedParams | TelegramRichMessageContextParams;
      plainText: string;
      reportChatId: string | number;
      hasInlineKeyboard: boolean;
    };

    const start = sender.parts.length;
    const deliveryResults: TelegramSendResult[] = [];
    const buildReceipt = () => {
      if (deliveryResults.length < 2) {
        return deliveryResults[0]?.receipt;
      }
      const receipt = createMessageReceiptFromOutboundResults({
        results: deliveryResults,
        kind: "text",
      });
      receipt.parts.forEach((part, index) => {
        part.index = index;
        if (part.replyToId) {
          receipt.replyToId ??= part.replyToId;
        }
      });
      return receipt;
    };
    let pendingChunk: PendingChunk | undefined;
    let finalMeta: TelegramSendResult["meta"] | undefined;

    const flushChunk = async (chunk: PendingChunk, finalPart: boolean) => {
      let keyboardError: unknown;
      if (finalPart && replyMarkup && !chunk.hasInlineKeyboard) {
        try {
          await api.editMessageReplyMarkup(chunk.reportChatId, chunk.messageId, {
            reply_markup: replyMarkup,
          });
          finalMeta = {
            telegramDeliveredText: chunk.plainText,
            telegramHasInlineKeyboard: true,
          };
        } catch (error) {
          keyboardError = error;
        }
      }
      await recordDeliveredPromptContext(
        {
          message: chunk.result,
          messageId: chunk.messageId,
          text: chunk.plainText,
          ...(chunk.acceptedParams?.message_thread_id !== undefined
            ? { messageThreadId: chunk.acceptedParams.message_thread_id }
            : {}),
        },
        finalPart,
      );
      if (keyboardError !== undefined) {
        throw keyboardError instanceof Error
          ? keyboardError
          : new Error(formatErrorMessage(keyboardError));
      }
    };

    const flushPending = async (finalPart: boolean) => {
      const chunk = pendingChunk;
      pendingChunk = undefined;
      if (chunk) {
        await flushChunk(chunk, finalPart);
      }
    };

    const captionPages = options.mediaProgress
      ? new Array<{ length: number; accepted: boolean }>()
      : undefined;
    const record = async (params: Omit<PendingChunk, "reportChatId">) => {
      captionPages?.push({ length: params.plainText.length, accepted: true });
      const { messageId } = params;
      if (sender.parts.length === start + 1) {
        await options.beforeFirstAccepted?.();
      }
      await recordSentMessage(chatId, messageId, cfg, {
        accountId: account.accountId,
        agentId: ownerAgentId,
      });
      await reportDelivery({
        messageId,
        acceptedReplyToMessageId: resolveAcceptedReplyToMessageId(params.acceptedParams) ?? null,
        fallbackChatId: params.result?.chat?.id ?? chatId,
        message: params.result,
        meta: {
          telegramDeliveredText: params.plainText,
          telegramHasInlineKeyboard: params.hasInlineKeyboard,
        },
        kind: "text",
        onPrepared: (delivery) => deliveryResults.push(delivery),
      });
      const previousChunk = pendingChunk;
      pendingChunk = {
        ...params,
        reportChatId: params.result?.chat?.id ?? chatId,
      };
      if (previousChunk) {
        await flushChunk(previousChunk, false);
      }
    };

    const partialDeliveryResult = () => {
      const receipt = buildReceipt();
      return receipt ? { receipt } : {};
    };

    const tracking = {
      invalidate: () => opts.promptContextProjectionPlan?.cursor.invalidate(),
      onRejected: (error: unknown, plainText: string) => {
        captionPages?.push({ length: plainText.length, accepted: false });
        logVerbose(
          `telegram ${context} text chunk rejected; continuing: ${formatErrorMessage(error)}`,
        );
      },
      onSilentSkip: (error: unknown) =>
        logVerbose(
          `telegram ${context} text chunk rendered empty; skipping: ${formatErrorMessage(error)}`,
        ),
      partialDeliveryResult,
    };
    const alreadyUsed = options.replyToAlreadyUsed === true;
    const maxChars = Math.min(
      opts.textLimit ?? Number.POSITIVE_INFINITY,
      resolveTelegramTextChunkLimit({
        cfg,
        accountId: account.accountId,
        ...(textMode === "html" ? { formatting: { parseMode: "HTML" } } : {}),
      }),
    );
    const pages = planTelegramTextDeliveryPages({
      text:
        textMode === "html" ? renderTelegramHtmlText(rawText, { textMode, tableMode }) : rawText,
      maxChars,
      tableMode,
      chunkMode: opts.chunkMode ?? resolveChunkMode(cfg, "telegram", account.accountId),
      richMessages: useRichMessages,
      skipEntityDetection: linkPreview === false,
      ...(textMode === "html" ? { textMode: "html" as const } : {}),
      warn: (message) => sendLogger.warn(message),
    });
    try {
      await sender.sendText({
        pages,
        context,
        tracking,
        drainFallback: true,
        observe: record,
        preparePage: (index) => ({
          requestParams: (fallback) => {
            const count = Math.max(pages.length, fallback?.count ?? pages.length);
            const includeReply = !alreadyUsed && (!singleUseReplyTo || count === 1);
            const finalPart =
              index === pages.length - 1 && (!fallback || fallback.index === fallback.count - 1);
            return {
              ...buildThreadParams(includeReply),
              ...pendingMessageEffectParams(),
              ...(finalPart && replyMarkup ? { reply_markup: replyMarkup } : {}),
              ...(linkPreviewOptions ? { link_preview_options: linkPreviewOptions } : {}),
              ...(opts.silent === true ? { disable_notification: true } : {}),
            };
          },
        }),
      });
      await flushPending(true);
      const parts = sender.parts.slice(start);
      const last = parts.at(-1);
      const lastMessageId = last ? String(last.messageId) : "";
      const lastChatId = String(last?.result.chat?.id ?? chatId);
      const receipt = buildReceipt();
      return {
        messageId: lastMessageId,
        chatId: lastChatId,
        ...(receipt ? { receipt } : {}),
        ...(finalMeta ? { meta: finalMeta } : {}),
      };
    } catch (error) {
      if (isChannelPartialDeliveryError(error) || !isTelegramEmptyContentError(error)) {
        opts.promptContextProjectionPlan?.cursor.invalidate();
      }
      try {
        await flushPending(false);
      } catch (flushError) {
        sendLogger.warn(
          `telegram ${context} delivery bookkeeping cleanup failed: ${formatErrorMessage(flushError)}`,
        );
      }
      if (
        options.mediaProgress &&
        captionPages?.some((page) => !page.accepted) &&
        pages.map((page) => page.plainText).join("") === rawText
      ) {
        options.mediaProgress.captionPages = captionPages;
        if (
          replyMarkup &&
          opts.buttons &&
          captionPages.at(-1)?.accepted === false &&
          !sender.parts.slice(start).some((part) => part.hasInlineKeyboard)
        ) {
          options.mediaProgress.pendingCaptionData = { telegram: { buttons: opts.buttons } };
        }
      }
      return sender.fail(error, start, partialDeliveryResult());
    }
  };
}
