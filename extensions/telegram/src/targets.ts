import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";
import { collectErrorGraphCandidates, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { parseStrictInteger, parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";

export type TelegramTarget = {
  chatId: string;
  messageThreadId?: number;
  directMessagesTopicId?: number;
  chatType: "direct" | "group" | "unknown";
};

const TELEGRAM_NUMERIC_CHAT_ID_REGEX = /^-?\d+$/;
const TELEGRAM_USERNAME_REGEX = /^[A-Za-z0-9_]{5,}$/i;
const TELEGRAM_TOPIC_SUFFIX_REGEX = /^(.+?):(?:(direct-topic|topic):)?(\d+)$/;

export const TELEGRAM_INVALID_TOPIC_ID_MESSAGE =
  "Telegram topic ID must be a positive safe integer.";

const TELEGRAM_INTERNAL_PREFIXES_RE = /^(?:telegram|tg):(?:\s*(?:telegram|tg|group):)*/i;

export function stripTelegramInternalPrefixes(to: string): string {
  return to.trim().replace(TELEGRAM_INTERNAL_PREFIXES_RE, "").trim();
}

export function telegramThreadParent(
  value: string,
  inputError: (message: string) => Error = Error,
) {
  const { chatId, messageThreadId, directMessagesTopicId } = parseTelegramTarget(value);
  if (
    messageThreadId != null ||
    directMessagesTopicId != null ||
    !/^-?[1-9]\d*$/.test(chatId) ||
    parseStrictInteger(chatId) === undefined
  ) {
    throw inputError("Select one numeric Telegram parent chat, without a topic suffix.");
  }
  return chatId;
}

export function normalizeTelegramChatId(raw: string): string | undefined {
  const stripped = stripTelegramInternalPrefixes(raw);
  return TELEGRAM_NUMERIC_CHAT_ID_REGEX.test(stripped) ? stripped : undefined;
}

export function isNumericTelegramChatId(raw: string): boolean {
  return TELEGRAM_NUMERIC_CHAT_ID_REGEX.test(raw.trim());
}

export function resolveTelegramDirectTarget(params: {
  senderId: string;
}): ReturnType<NonNullable<ChannelMessagingAdapter["resolveDirectTarget"]>> {
  const chatId = normalizeTelegramChatId(params.senderId);
  if (chatId) {
    return chatId.startsWith("-") ? undefined : { kind: "direct", to: chatId };
  }
  const handle = normalizeTelegramLookupTarget(params.senderId);
  return handle
    ? {
        kind: "unreachable",
        reason: `Telegram bots cannot open a DM with ${handle} by username; use the numeric user id.`,
      }
    : undefined;
}

function describeTelegramDirectSendFailure(params: { error: unknown }): string | undefined {
  const message = collectErrorGraphCandidates(params.error, (current) => [
    current.cause,
    current.error,
  ])
    .map((candidate) => formatErrorMessage(candidate))
    .join("\n");
  if (/bot was blocked by the user/i.test(message)) {
    return "You blocked this Telegram bot. Unblock it in Telegram to get notifications here.";
  }
  if (/user is deactivated/i.test(message)) {
    return "This Telegram account is deactivated.";
  }
  if (/bot can't initiate conversation with a user/i.test(message)) {
    return "Telegram won't let this bot message you until you open it in Telegram and press Start.";
  }
  if (/chat not found/i.test(message)) {
    return "Telegram couldn’t find the chat. Try selecting Start in the bot’s chat, or check which Telegram account you linked.";
  }
  return undefined;
}

export const telegramDirectMessaging = {
  resolveDirectTarget: resolveTelegramDirectTarget,
  describeDirectSendFailure: describeTelegramDirectSendFailure,
};

export function normalizeTelegramOutboundTarget(raw: string): string {
  const trimmed = raw.trim();
  // Numeric channel IDs are local. A positive suffix can mean a topic
  // on the username "channel", so only strip this prefix on negative IDs.
  const numeric = /^(?:group:|channel:(?=-))(-?\d+(?::(?:direct-topic|topic):\d+|:\d+)?)$/i.exec(
    trimmed,
  );
  return numeric?.[1] ?? raw;
}

export function normalizeTelegramLookupTarget(raw: string): string | undefined {
  const stripped = stripTelegramInternalPrefixes(raw);
  if (TELEGRAM_NUMERIC_CHAT_ID_REGEX.test(stripped)) {
    return stripped;
  }
  const tmeMatch = /^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]+)$/i.exec(stripped);
  if (tmeMatch?.[1]) {
    return `@${tmeMatch[1]}`;
  }
  const handle = stripped.startsWith("@") ? stripped.slice(1) : stripped;
  return TELEGRAM_USERNAME_REGEX.test(handle) ? `@${handle}` : undefined;
}

export function resolveTelegramChatType(chatId: string): "direct" | "group" | "unknown" {
  const trimmed = chatId.trim();
  if (TELEGRAM_NUMERIC_CHAT_ID_REGEX.test(trimmed)) {
    return trimmed.startsWith("-") ? "group" : "direct";
  }
  return "unknown";
}

function normalizeTelegramTopicTarget(raw: string) {
  return stripTelegramInternalPrefixes(normalizeTelegramOutboundTarget(raw));
}

export function parseTelegramTarget(to: string): TelegramTarget {
  const normalized = normalizeTelegramTopicTarget(to);
  const match = TELEGRAM_TOPIC_SUFFIX_REGEX.exec(normalized);
  const chatId = match?.[1];
  const topicIdText = match?.[3];
  if (chatId && topicIdText) {
    const directTopic = match[2] === "direct-topic";
    const topicId = parseStrictPositiveInteger(topicIdText);
    if (topicId !== undefined) {
      return directTopic
        ? { chatId, directMessagesTopicId: topicId, chatType: resolveTelegramChatType(chatId) }
        : { chatId, messageThreadId: topicId, chatType: resolveTelegramChatType(chatId) };
    }
  }
  return {
    chatId: normalized,
    chatType: match ? "unknown" : resolveTelegramChatType(normalized),
  };
}

// A delivery ID can be inherited from an ordinary private reply. Only a
// matching topic address corroborates an unflagged ID in Telegram's receipt.
export function matchesTelegramTopicAddress(
  target: TelegramTarget,
  threadId: number | undefined,
): boolean {
  return threadId !== undefined && target.messageThreadId === threadId;
}

export function hasRejectedTelegramTopic(raw: string): boolean {
  const normalized = normalizeTelegramTopicTarget(raw);
  const base = TELEGRAM_TOPIC_SUFFIX_REGEX.exec(normalized)?.[1];
  return (
    base !== undefined &&
    normalizeTelegramLookupTarget(base) !== undefined &&
    parseTelegramTarget(normalized).chatId === normalized
  );
}

export function resolveTelegramTargetChatType(target: string): "direct" | "group" | "unknown" {
  return parseTelegramTarget(target).chatType;
}

export function replaceTelegramTargetChatId(raw: string, chatId: string): string {
  const target = parseTelegramTarget(raw);
  return target.directMessagesTopicId != null
    ? `${chatId}:direct-topic:${target.directMessagesTopicId}`
    : target.messageThreadId == null
      ? chatId
      : raw.includes(":topic:")
        ? `${chatId}:topic:${target.messageThreadId}`
        : `${chatId}:${target.messageThreadId}`;
}
