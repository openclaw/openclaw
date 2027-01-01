import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { TELEGRAM_INVALID_TOPIC_ID_MESSAGE } from "./targets.js";

export const TELEGRAM_GENERAL_TOPIC_ID = 1;

export type TelegramThreadSpec = {
  id?: number;
  scope: "direct-messages" | "dm" | "forum" | "none";
};

export function resolveTelegramSupergroupThreadScope(chat: {
  type?: string;
  is_direct_messages?: boolean;
  is_forum?: boolean;
}): "direct-messages" | "forum" | undefined {
  if (chat.type !== "supergroup") {
    return undefined;
  }
  return chat.is_direct_messages === true
    ? "direct-messages"
    : chat.is_forum === true
      ? "forum"
      : undefined;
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
