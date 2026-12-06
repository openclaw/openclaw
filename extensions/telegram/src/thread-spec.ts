import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { TELEGRAM_INVALID_TOPIC_ID_MESSAGE } from "./targets.js";

export type TelegramThreadSpec = {
  id?: number;
  /** dm is the historical bot-private topic scope. */
  scope: "direct-messages" | "dm" | "forum" | "none";
};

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
  // Bot-private topics retain the historical dm scope. A :topic: marker on a
  // group remains forum semantics; channel Direct Messages require their
  // distinct :direct-topic: marker and never infer from a negative chat id.
  return {
    id: topicId,
    scope: params.chatType === "direct" ? "dm" : "forum",
  };
}
