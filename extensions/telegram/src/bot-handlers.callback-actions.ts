import type { Message, User } from "grammy/types";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { buildTelegramThreadParams, type TelegramThreadSpec } from "./bot/helpers.js";
import type { TelegramCallbackButton } from "./button-types.js";
import { escapeTelegramHtml } from "./format-html.js";
import {
  isRecoverableTelegramNetworkError,
  isSafeToRetrySendError,
  isTelegramBadRequestError,
  isTelegramClientRejection,
  isTelegramEditTargetMissingError,
  isTelegramMessageHasNoTextError,
  isTelegramMessageNotModifiedError,
  isTelegramRateLimitError,
  isTelegramServerError,
} from "./network-errors.js";
import type { TelegramQuestionCallback } from "./question-callback-data.js";
import type { TelegramInputRichMessage } from "./rich-message.js";
import { buildInlineKeyboard } from "./send.js";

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

function isTelegramRichCallbackMessage(callbackMessage: Message): boolean {
  return "rich_message" in callbackMessage && Boolean(callbackMessage.rich_message);
}

export function buildTelegramLiteralRichMessage(text: string): TelegramInputRichMessage {
  const paragraphs = text.split(/\n{2,}/).filter(Boolean);
  return {
    blocks: (paragraphs.length === 0 ? [" "] : paragraphs).map((paragraph) => ({
      type: "paragraph",
      text: paragraph,
    })),
    skip_entity_detection: true,
  };
}

export function buildTelegramModelSelectionConfirmation({
  model,
  agentRuntime,
  defaultAuthProfileNotice,
}: {
  model: string | undefined;
  agentRuntime: string;
  defaultAuthProfileNotice: string | undefined;
}): { html: string; richMessage: TelegramInputRichMessage } {
  type ConfirmationPart = string | { type: "bold"; text: string };
  const runtime: ConfirmationPart[] = ["Runtime set to ", { type: "bold", text: agentRuntime }];
  const paragraphs: ConfirmationPart[][] = [
    model === undefined
      ? ["✅ Model reset to default"]
      : ["✅ Model changed to ", { type: "bold", text: model }],
    model === undefined
      ? [
          "Session model selection cleared. ",
          ...(defaultAuthProfileNotice ? [defaultAuthProfileNotice, " "] : []),
          ...runtime,
          " from configured policy. New replies use the agent's configured default.",
        ]
      : [
          "Session-only model selection. ",
          ...runtime,
          ". The agent default in openclaw.json is unchanged. This chat keeps the model selection across /new and /reset; use /model default -s to clear the session model selection.",
        ],
  ];
  return {
    html: paragraphs
      .map((parts) =>
        parts
          .map((part) =>
            typeof part === "string"
              ? escapeTelegramHtml(part)
              : `<b>${escapeTelegramHtml(part.text)}</b>`,
          )
          .join(""),
      )
      .join("\n\n"),
    richMessage: {
      blocks: paragraphs.map((parts) => ({ type: "paragraph", text: parts })),
      skip_entity_detection: true,
    },
  };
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
    return await bot.api.editMessageText(
      callbackMessage.chat.id,
      callbackMessage.message_id,
      text,
      editParams ? withCallbackBusinessParams(editParams) : callbackBusinessParams,
    );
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
    return await bot.api.sendMessage(callbackMessage.chat.id, text, mergedParams);
  };

  const editCallbackMessageWithButtons = async (
    text: string,
    buttons: TelegramCallbackButton[][],
    extra?: {
      parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
      richMessage?: TelegramInputRichMessage;
      retryTransientEdit?: boolean;
    },
  ): Promise<boolean> => {
    const keyboard = buildInlineKeyboard(buttons);
    const parseParams = extra?.parse_mode ? { parse_mode: extra.parse_mode } : undefined;
    const editParams = keyboard ? { reply_markup: keyboard, ...parseParams } : parseParams;
    const richMessage = isTelegramRichCallbackMessage(callbackMessage)
      ? extra?.richMessage
      : undefined;
    const edit = async () => {
      if (richMessage) {
        await bot.api.raw.editMessageText({
          chat_id: callbackMessage.chat.id,
          message_id: callbackMessage.message_id,
          rich_message: richMessage,
          ...(keyboard ? { reply_markup: keyboard } : {}),
          ...callbackBusinessParams,
        });
      } else {
        await editCallbackMessage(text, editParams);
      }
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        await edit();
        return true;
      } catch (editErr) {
        const errStr = formatErrorMessage(editErr);
        if (
          errStr.includes("message is not modified") ||
          (richMessage && isTelegramMessageNotModifiedError(editErr))
        ) {
          return true;
        }
        if (
          attempt === 0 &&
          extra?.retryTransientEdit &&
          (isTelegramServerError(editErr) ||
            (!isTelegramClientRejection(editErr) && isRecoverableTelegramNetworkError(editErr)))
        ) {
          continue;
        }
        const canReplace = richMessage
          ? isTelegramMessageHasNoTextError(editErr) ||
            (isTelegramBadRequestError(editErr) &&
              !isTelegramEditTargetMissingError(editErr) &&
              /\bRICH_MESSAGE_[A-Z0-9_]+\b|rich[_ ]?message|InputRich/i.test(errStr))
          : errStr.includes("no text in the message");
        if (!canReplace) {
          throw editErr;
        }
        break;
      }
    }
    try {
      await replyToCallbackChat(text, editParams);
    } catch (sendErr) {
      if (
        !richMessage ||
        isTelegramClientRejection(sendErr) ||
        isSafeToRetrySendError(sendErr) ||
        isTelegramRateLimitError(sendErr)
      ) {
        throw sendErr;
      }
      logVerbose(`telegram: callback replacement delivery is unknown: ${String(sendErr)}`);
      return false;
    }
    try {
      await deleteCallbackMessage();
    } catch {
      await editCallbackButtons([]).catch(() => {});
    }
    return true;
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
                // Selective Force Reply targets mentioned users or the sender of the
                // replied-to message. The question is bot-authored, so mention the tapper.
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
    // Keep the existing answer route until Telegram accepts its replacement.
    await params.actions.clearCallbackButtons().catch(() => {});
  }
}

export async function handleTelegramQuestionCallback(params: {
  callback: TelegramQuestionCallback;
  cfg: ResolveQuestionParams["cfg"];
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
      senderId: params.senderId,
      clientDisplayName: "Telegram question",
    });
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
