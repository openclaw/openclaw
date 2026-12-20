import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  extractTelegramForumFlag,
  resolveTelegramForumThreadId,
  resolveTelegramMessageForumFlagHint,
  TELEGRAM_GENERAL_TOPIC_ID,
  type TelegramThreadSpec,
} from "./bot/helpers.js";

type TelegramThreadMessage = {
  message_id?: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  direct_messages_topic?: { topic_id?: number };
  chat?: { id?: string | number; type?: string; is_forum?: boolean };
};

function isTelegramNonForumReplyChain(message: TelegramThreadMessage): boolean {
  const chatType = message.chat?.type;
  return (
    (chatType === "group" || chatType === "supergroup") &&
    resolveTelegramMessageForumFlagHint({
      chatType,
      isForum: message.chat?.is_forum,
      isTopicMessage: message.is_topic_message,
    }) !== true
  );
}

export function resolveTelegramMessageWritebackTarget(message: unknown) {
  if (!isRecord(message) || !isRecord(message.chat)) {
    return undefined;
  }
  const chat = message.chat;
  const inbox = message.direct_messages_topic;
  if (typeof chat.id !== "string" && typeof chat.id !== "number") {
    return undefined;
  }
  const chatId = String(chat.id);
  if (isRecord(inbox) && typeof inbox.topic_id === "number") {
    return { chatId, directMessagesTopicId: inbox.topic_id };
  }
  if (chat.is_direct_messages === true) {
    return undefined;
  }
  const topic = message.is_topic_message === true;
  const threadId =
    typeof message.message_thread_id === "number" ? message.message_thread_id : undefined;
  const messageThreadId =
    chat.type === "supergroup"
      ? resolveTelegramForumThreadId({
          isForum: resolveTelegramMessageForumFlagHint({
            chatType: chat.type,
            isForum: extractTelegramForumFlag(chat),
            isTopicMessage: topic,
          }),
          messageThreadId: threadId,
        })
      : topic
        ? threadId
        : undefined;
  return { chatId, messageThreadId };
}

export function resolveTelegramWritebackTarget(params: {
  message: TelegramThreadMessage;
  successfulSendThread?: TelegramThreadSpec;
}) {
  const { message, successfulSendThread: thread } = params;
  if (thread?.id === undefined) {
    return resolveTelegramMessageWritebackTarget(message);
  }
  if (
    thread.scope === "forum" &&
    thread.id === TELEGRAM_GENERAL_TOPIC_ID &&
    (message.chat?.type !== "supergroup" || isTelegramNonForumReplyChain(message))
  ) {
    return undefined;
  }
  const chatId = message.chat?.id;
  if (chatId == null) {
    return undefined;
  }
  return thread.scope === "direct-messages"
    ? { chatId: String(chatId), directMessagesTopicId: thread.id }
    : { chatId: String(chatId), messageThreadId: thread.id };
}

export function resolveTelegramProviderObservedThreadId(params: {
  message: TelegramThreadMessage;
  successfulSendThread?: TelegramThreadSpec;
}): number | undefined {
  if (params.successfulSendThread?.scope === "direct-messages") {
    return params.message.direct_messages_topic?.topic_id;
  }
  if (typeof params.message.message_thread_id === "number") {
    if (
      params.successfulSendThread?.id === undefined &&
      isTelegramNonForumReplyChain(params.message)
    ) {
      return undefined;
    }
    return params.message.message_thread_id;
  }
  return params.message.chat?.type === "supergroup" &&
    params.successfulSendThread?.scope === "forum" &&
    params.successfulSendThread.id === TELEGRAM_GENERAL_TOPIC_ID
    ? TELEGRAM_GENERAL_TOPIC_ID
    : undefined;
}

export function resolveTelegramProviderObservedThreadSpec(params: {
  message: TelegramThreadMessage;
  successfulSendThread?: TelegramThreadSpec;
}): TelegramThreadSpec | undefined {
  const providerThreadId = resolveTelegramProviderObservedThreadId(params);
  const successfulSendThread = params.successfulSendThread;
  if (providerThreadId === undefined) {
    return successfulSendThread?.id === undefined && isTelegramNonForumReplyChain(params.message)
      ? { scope: "none" }
      : undefined;
  }
  if (successfulSendThread?.id !== providerThreadId || successfulSendThread.scope === "none") {
    return undefined;
  }
  return { scope: successfulSendThread.scope, id: providerThreadId };
}

export function assertTelegramProviderThread(params: {
  message: TelegramThreadMessage;
  successfulSendThread?: TelegramThreadSpec;
}): void {
  const expectedThreadId = params.successfulSendThread?.id;
  if (expectedThreadId === undefined) {
    return;
  }
  const providerThreadId = resolveTelegramProviderObservedThreadId(params);
  if (providerThreadId !== expectedThreadId) {
    throw new Error(
      `Telegram delivered message ${params.message.message_id ?? "unknown"} to topic ${providerThreadId ?? "unknown"}; expected topic ${expectedThreadId}`,
    );
  }
}
