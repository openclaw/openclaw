import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { parseTelegramThreadId } from "./outbound-params.js";
import {
  normalizeTelegramOutboundTarget,
  parseTelegramTarget,
  TELEGRAM_INVALID_TOPIC_ID_MESSAGE,
  type TelegramTarget,
} from "./targets.js";

export type TelegramThreadSpec = {
  id?: number;
  scope: "direct-messages" | "dm" | "forum" | "none";
};

export function isTelegramPrivateTopicRoute(params: {
  to?: string;
  threadId?: string | number;
  chatType?: TelegramTarget["chatType"] | "channel";
  sessionTo?: string;
  sessionChatType?: TelegramTarget["chatType"] | "channel";
}): boolean {
  const parse = (to?: string) =>
    to?.trim() ? parseTelegramTarget(normalizeTelegramOutboundTarget(to)) : undefined;
  const target = parse(params.to);
  let chatType = target && target.chatType !== "unknown" ? target.chatType : params.chatType;
  if (!chatType || chatType === "unknown") {
    const session = parse(params.sessionTo);
    if (!target || session?.chatId.toLowerCase() === target.chatId.toLowerCase()) {
      chatType =
        !target && session && session.chatType !== "unknown"
          ? session.chatType
          : params.sessionChatType;
    }
  }
  try {
    const spec = resolveTelegramSendThreadSpec({
      targetMessageThreadId: target?.messageThreadId,
      targetDirectMessagesTopicId: target?.directMessagesTopicId,
      messageThreadId: parseTelegramThreadId(params.threadId),
      chatType: chatType === "channel" ? "unknown" : chatType,
    });
    return spec?.scope === "dm";
  } catch {
    return false;
  }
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
