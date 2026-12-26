import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { TELEGRAM_INVALID_TOPIC_ID_MESSAGE } from "./targets.js";

export type TelegramThreadSpec = {
  id?: number;
  scope: "direct-messages" | "dm" | "forum" | "none";
};

export const TELEGRAM_GENERAL_TOPIC_ID = 1;

type TelegramThreadParams = {
  direct_messages_topic_id?: number;
  message_thread_id?: number;
};

export function buildTelegramThreadParams(
  thread?: TelegramThreadSpec | null,
): TelegramThreadParams | undefined {
  if (thread?.id == null) {
    return undefined;
  }
  const normalized = Math.trunc(thread.id);

  if (!Number.isFinite(normalized)) {
    return undefined;
  }

  if (thread.scope === "dm") {
    return normalized > 0 ? { message_thread_id: normalized } : undefined;
  }

  if (thread.scope === "direct-messages") {
    return normalized > 0 ? { direct_messages_topic_id: normalized } : undefined;
  }

  if (thread.scope === "none") {
    return undefined;
  }

  if (normalized === TELEGRAM_GENERAL_TOPIC_ID) {
    return undefined;
  }

  return { message_thread_id: normalized };
}

export function resolveTelegramSendThreadSpec(params: {
  targetMessageThreadId?: number;
  targetDirectMessagesTopicId?: number;
  messageThreadId?: number;
  chatType?: "direct" | "group" | "unknown";
}): TelegramThreadSpec | undefined {
  if (params.targetDirectMessagesTopicId != null) {
    return { id: params.targetDirectMessagesTopicId, scope: "direct-messages" };
  }
  const messageThreadId = params.messageThreadId ?? params.targetMessageThreadId;
  if (messageThreadId == null) {
    return undefined;
  }
  const topicId = parseStrictPositiveInteger(messageThreadId);
  if (topicId === undefined) {
    throw new Error(TELEGRAM_INVALID_TOPIC_ID_MESSAGE);
  }
  return {
    id: topicId,
    scope: params.chatType === "direct" ? "dm" : "forum",
  };
}
