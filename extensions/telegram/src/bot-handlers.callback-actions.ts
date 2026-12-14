import type { Message, User } from "grammy/types";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { buildTelegramThreadParams, type TelegramThreadSpec } from "./bot/helpers.js";
import type { TelegramCallbackButton } from "./button-types.js";
import { mergeTelegramPartialDeliveryError } from "./chunk-delivery.js";
import type { TelegramQuestionCallback } from "./question-callback-data.js";
import { splitTelegramPlainTextDeliveryChunks } from "./rich-plain-fallback.js";
import { isTelegramMessageTooLongError } from "./send-error-predicates.js";
import { buildInlineKeyboard } from "./send.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./text-chunk-limit.js";

type TelegramCallbackReplyParams = Omit<
  NonNullable<Parameters<RegisterTelegramHandlerParams["bot"]["api"]["sendMessage"]>[2]>,
  "direct_messages_topic_id" | "message_thread_id"
>;
type TelegramCallbackEditParams = Parameters<
  RegisterTelegramHandlerParams["bot"]["api"]["editMessageText"]
>[3];

export type TelegramCallbackMessageActions = ReturnType<
  typeof createTelegramCallbackMessageActions
>;

function requireCallbackText(text: string | undefined): string {
  if (!text?.trim()) {
    throw new PlatformMessageNotDispatchedError("Telegram callback reply has no visible text", {
      cause: undefined,
      retryable: false,
    });
  }
  return text;
}

export function createTelegramCallbackMessageActions(params: {
  bot: RegisterTelegramHandlerParams["bot"];
  callbackMessage: Message;
  threadSpec: TelegramThreadSpec;
}) {
  const { bot, callbackMessage, threadSpec } = params;
  const callbackBusinessParams =
    callbackMessage.business_connection_id !== undefined
      ? { business_connection_id: callbackMessage.business_connection_id }
      : undefined;
  const withCallbackBusinessParams = <T extends object>(value: T) =>
    callbackBusinessParams ? { ...callbackBusinessParams, ...value } : value;

  const editCallbackMessage = async (text: string, editParams?: TelegramCallbackEditParams) => {
    const plainText = !editParams?.parse_mode && !editParams?.entities;
    if (plainText) {
      requireCallbackText(text);
    }
    try {
      return await bot.api.editMessageText(
        callbackMessage.chat.id,
        callbackMessage.message_id,
        text,
        editParams ? withCallbackBusinessParams(editParams) : callbackBusinessParams,
      );
    } catch (error) {
      // Let Telegram apply its own size and whitespace rules before replacing
      // an editable card and losing its message identity.
      if (plainText && isTelegramMessageTooLongError(error)) {
        return await replaceCallbackMessage(text, editParams);
      }
      throw error;
    }
  };

  const editCallbackButtons = async (buttons: TelegramCallbackButton[][]) => {
    return await bot.api.editMessageReplyMarkup(
      callbackMessage.chat.id,
      callbackMessage.message_id,
      withCallbackBusinessParams({
        reply_markup: buildInlineKeyboard(buttons) ?? { inline_keyboard: [] },
      }),
    );
  };

  const deleteCallbackMessage = async () => {
    return callbackBusinessParams
      ? await bot.api.deleteBusinessMessages(callbackBusinessParams.business_connection_id, [
          callbackMessage.message_id,
        ])
      : await bot.api.deleteMessage(callbackMessage.chat.id, callbackMessage.message_id);
  };

  const replyToCallbackChat = async (text: string, replyParams?: TelegramCallbackReplyParams) => {
    const threadParams = buildTelegramThreadParams(threadSpec);
    const mergedParams =
      callbackBusinessParams || threadParams || replyParams
        ? { ...replyParams, ...callbackBusinessParams, ...threadParams }
        : replyParams;
    const plainText = !replyParams?.parse_mode && !replyParams?.entities;
    const chunks = plainText
      ? splitTelegramPlainTextDeliveryChunks(text, TELEGRAM_TEXT_CHUNK_LIMIT)
      : [text];
    const lastChunk = plainText ? requireCallbackText(chunks.at(-1)) : text;
    const messageIds: string[] = [];
    try {
      for (const chunk of chunks.slice(0, -1)) {
        const sent = await bot.api.sendMessage(callbackMessage.chat.id, chunk, {
          ...mergedParams,
          reply_markup: undefined,
        });
        messageIds.push(String(sent.message_id));
      }
      return await bot.api.sendMessage(callbackMessage.chat.id, lastChunk, mergedParams);
    } catch (error) {
      if (messageIds.length === 0) {
        throw error;
      }
      // Replaying the callback would duplicate these confirmed sends. Preserve
      // their identities so ingress records a partial failure instead.
      throw mergeTelegramPartialDeliveryError(error, {
        messageIds,
        visibleReplySent: true,
      });
    }
  };

  const replaceCallbackMessage = async (
    text: string,
    replyParams?: TelegramCallbackReplyParams,
  ) => {
    const message = await replyToCallbackChat(text, replyParams);
    try {
      await deleteCallbackMessage();
    } catch {
      await editCallbackButtons([]).catch(() => {});
    }
    return message;
  };

  const editCallbackMessageWithButtons = async (
    text: string,
    buttons: TelegramCallbackButton[][],
    extra?: { parse_mode?: "HTML" | "Markdown" | "MarkdownV2" },
  ) => {
    const keyboard = buildInlineKeyboard(buttons);
    const editParams = keyboard ? { reply_markup: keyboard, ...extra } : extra;
    try {
      await editCallbackMessage(text, editParams);
    } catch (editErr) {
      const errStr = String(editErr);
      if (errStr.includes("no text in the message")) {
        await replaceCallbackMessage(text, editParams);
      } else if (!errStr.includes("message is not modified")) {
        throw editErr;
      }
    }
  };

  return {
    editCallbackMessage,
    clearCallbackButtons: () => editCallbackButtons([]),
    editCallbackButtons,
    editCallbackMessageWithButtons,
    deleteCallbackMessage,
    replyToCallbackChat,
  };
}
type ResolveQuestionParams = Parameters<typeof questionGatewayRuntime.resolveOption>[0];
type QuestionFeedbackMode = "terminal" | "retry" | "custom-input";

export async function sendTelegramQuestionFeedback(params: {
  actions: TelegramCallbackMessageActions;
  text: string;
  mode: QuestionFeedbackMode;
  isGroup: boolean;
  user: User;
}): Promise<void> {
  if (params.mode === "terminal") {
    await params.actions.clearCallbackButtons().catch(() => {});
  }
  const groupCustomInput = params.mode === "custom-input" && params.isGroup;
  const text = groupCustomInput
    ? `${params.user.first_name}, reply with your own answer.`
    : params.text;
  await params.actions.replyToCallbackChat(
    text,
    params.mode === "custom-input"
      ? {
          ...(groupCustomInput
            ? {
                entities: [
                  {
                    type: "text_mention" as const,
                    offset: 0,
                    length: params.user.first_name.length,
                    user: params.user,
                  },
                ],
              }
            : {}),
          reply_markup: { force_reply: true, selective: groupCustomInput },
        }
      : undefined,
  );
  if (params.mode === "custom-input") {
    await params.actions.clearCallbackButtons().catch(() => {});
  }
}

export async function handleTelegramQuestionCallback(params: {
  callback: TelegramQuestionCallback;
  cfg: ResolveQuestionParams["cfg"];
  accountId: string;
  senderId: string;
  feedback: (text: string, mode: QuestionFeedbackMode) => Promise<unknown>;
}): Promise<void> {
  try {
    const result = await questionGatewayRuntime.resolveOption({
      cfg: params.cfg,
      questionId: params.callback.questionId,
      ...(params.callback.intent === "custom-input"
        ? { customInput: true }
        : { optionIndex: params.callback.optionIndex }),
      version: 2,
      caller: { channelId: "telegram", accountId: params.accountId, senderId: params.senderId },
      clientDisplayName: "Telegram question",
    });
    if (result.status === "denied") {
      await params
        .feedback("Only the person who started this turn can answer this question.", "retry")
        .catch(() => {});
      return;
    }
    if (params.callback.intent === "custom-input") {
      const terminal = result.status === "already-terminal";
      await params.feedback(
        terminal ? "This question was already answered." : "Reply with your own answer.",
        terminal ? "terminal" : "custom-input",
      );
      return;
    }
    await params
      .feedback(
        result.status === "answered" ? "Answer submitted." : "This question was already answered.",
        "terminal",
      )
      .catch(() => {});
  } catch (error) {
    await params.feedback("Could not submit this answer.", "retry").catch(() => {});
    throw error;
  }
}
