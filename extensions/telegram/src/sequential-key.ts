import type { Message, UserFromGetMe } from "grammy/types";
import { parseExecApprovalCommandText } from "openclaw/plugin-sdk/approval-reply-runtime";
import {
  listChatCommands,
  maybeResolveTextAlias,
  normalizeCommandBody,
} from "openclaw/plugin-sdk/command-auth-native";
import {
  isAbortRequestText,
  isBtwRequestText,
} from "openclaw/plugin-sdk/command-primitives-runtime";
import { hasTelegramApprovalCallbackPrefix } from "./approval-callback-data.js";
import {
  getCachedTelegramForumFlag,
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramMessageForumFlagHint,
  resolveTelegramMessageThreadSpec,
  shouldUseTelegramDmThreadSession,
} from "./bot/helpers.js";
import { getPreparedTelegramPollAnswer } from "./poll-answer-context.js";
import { hasTelegramQuestionCallbackPrefix } from "./question-callback-data.js";
import { getPreparedTelegramWidgetQuery } from "./widgets/widget-query-context.js";

const TELEGRAM_READ_ONLY_COMMAND_KEYS = new Set([
  "agents",
  "commands",
  "context",
  "help",
  "models",
  "status",
  "subagents",
  "tasks",
  "tools",
  "whoami",
]);

// Control-lane admission is an inspection/interrupt privilege, not a restatement of
// `activeRunSafe`. `activeRunSafe` only says a command may execute while a turn is
// active; it also covers session-mutating commands (`/new`, `/reset`, `/think`) whose
// writes must stay ordered behind their own topic's pending input. `/approve` belongs
// here because the run that requested the approval is holding its own lane.
const TELEGRAM_ACTIVE_RUN_CONTROL_COMMAND_KEYS = new Set(["approve", "queue", "steer"]);

type TelegramSequentialKeyContext = {
  chat?: { id?: number };
  me?: UserFromGetMe;
  message?: Message;
  channelPost?: Message;
  editedMessage?: Message;
  editedChannelPost?: Message;
  update?: {
    message?: Message;
    edited_message?: Message;
    channel_post?: Message;
    edited_channel_post?: Message;
    callback_query?: { message?: Message; data?: string };
    /** Bot API 10.4 widget tap; it routes like a callback on its widget's chat. */
    widget_query?: { chat?: { id?: number } };
    message_reaction?: {
      chat?: { id?: number; type?: string; is_forum?: boolean; is_direct_messages?: boolean };
      message_id?: number;
    };
    poll_answer?: { poll_id?: string };
  };
};

function getTelegramMessageReactionSequentialKey(
  ctx: TelegramSequentialKeyContext,
): string | undefined {
  const reaction = ctx.update?.message_reaction;
  if (
    (reaction?.chat?.is_forum === true || reaction?.chat?.is_direct_messages === true) &&
    typeof reaction.chat.id === "number" &&
    typeof reaction.message_id === "number"
  ) {
    return `telegram:${reaction.chat.id}:message:${reaction.message_id}`;
  }
  const msg = getTelegramSequentialMessage(ctx);
  const isForum = resolveTelegramMessageForumFlagHint({
    chatType: msg?.chat?.type,
    isForum: msg?.chat?.is_forum,
    isTopicMessage: msg?.is_topic_message,
  });
  const isScopedMessage = isForum || msg?.chat.is_direct_messages === true;
  return isScopedMessage && typeof msg?.chat.id === "number" && typeof msg.message_id === "number"
    ? `telegram:${msg.chat.id}:message:${msg.message_id}`
    : undefined;
}

function resolveTelegramCommandKeyForControlLane(params: {
  rawText?: string;
  botUsername?: string;
}): string | undefined {
  const trimmed = params.rawText?.trim();
  if (!trimmed) {
    return undefined;
  }
  const alias = maybeResolveTextAlias(
    normalizeCommandBody(
      trimmed,
      params.botUsername ? { botUsername: params.botUsername } : undefined,
    ),
  );
  if (!alias) {
    return undefined;
  }
  return listChatCommands().find((entry) =>
    entry.textAliases.some((candidate) => candidate.trim().toLowerCase() === alias),
  )?.key;
}

export function isTelegramControlLaneText(params: {
  rawText?: string;
  botUsername?: string;
}): boolean {
  // Live polling and webhook admission already have bot identity. In defensive pre-identity
  // paths, accepting every @target admits foreign-bot commands; only canonical aborts fence.
  const abortCommandOptions = params.botUsername
    ? { botUsername: params.botUsername }
    : { targetedCommandMode: "pre-identity" as const };
  if (isAbortRequestText(params.rawText, abortCommandOptions)) {
    return true;
  }
  const key = resolveTelegramCommandKeyForControlLane(params);
  return (
    key !== undefined &&
    (TELEGRAM_ACTIVE_RUN_CONTROL_COMMAND_KEYS.has(key) || TELEGRAM_READ_ONLY_COMMAND_KEYS.has(key))
  );
}

export function getTelegramSideCommand(rawText: string | undefined, botUsername?: string) {
  const options = botUsername ? { botUsername } : undefined;
  if (isBtwRequestText(rawText, options)) {
    return "btw";
  }
  if (
    rawText &&
    /^\s*\/usage(?:\s|@|:)/iu.test(rawText) &&
    /^\/usage\s+cost$/iu.test(normalizeCommandBody(rawText, options))
  ) {
    return "usage-cost";
  }
  return undefined;
}

function getTelegramSequentialMessage(ctx: TelegramSequentialKeyContext): Message | undefined {
  return (
    ctx.message ??
    ctx.channelPost ??
    ctx.editedMessage ??
    ctx.editedChannelPost ??
    ctx.update?.message ??
    ctx.update?.edited_message ??
    ctx.update?.channel_post ??
    ctx.update?.edited_channel_post
  );
}

export function getTelegramSequentialKey(ctx: TelegramSequentialKeyContext): string {
  const reaction = ctx.update?.message_reaction;
  if (reaction?.chat?.id) {
    return `telegram:${reaction.chat.id}`;
  }
  const update = ctx.update;
  const pollId = update?.poll_answer?.poll_id;
  if (pollId) {
    const prepared = getPreparedTelegramPollAnswer(update);
    const entry = prepared?.entry;
    if (entry) {
      const threadId = "id" in entry.threadSpec ? entry.threadSpec.id : undefined;
      return threadId == null
        ? `telegram:${entry.chat.id}`
        : `telegram:${entry.chat.id}:topic:${threadId}`;
    }
    // Missing historical registry entries do no work, but keep duplicate answers
    // for the same unknown poll together while the handler records the miss.
    return `telegram:poll:${pollId}`;
  }
  const msg = getTelegramSequentialMessage(ctx) ?? ctx.update?.callback_query?.message;
  const chatId = msg?.chat?.id ?? ctx.chat?.id ?? ctx.update?.widget_query?.chat?.id;
  const chatLane = typeof chatId === "number" ? `telegram:${chatId}` : "telegram";
  const rawText = msg?.text ?? msg?.caption;
  const botUsername = ctx.me?.username;
  if (isTelegramControlLaneText({ rawText, botUsername })) {
    return `${chatLane}:control`;
  }
  const sideCommand = getTelegramSideCommand(rawText, botUsername);
  if (sideCommand) {
    const messageId = msg?.message_id;
    return typeof chatId === "number" && typeof messageId === "number"
      ? `${chatLane}:${sideCommand}:${messageId}`
      : `${chatLane}:${sideCommand}`;
  }
  const callbackData = ctx.update?.callback_query?.data;
  if (hasTelegramQuestionCallbackPrefix(callbackData)) {
    return `${chatLane}:question`;
  }
  if (
    hasTelegramApprovalCallbackPrefix(callbackData) ||
    (callbackData && parseExecApprovalCommandText(callbackData) !== null)
  ) {
    return `${chatLane}:approval`;
  }
  // Partial ingress updates use the unknown lane. General-topic messages can
  // omit both forum flags; retain the cached hint to prevent a base-lane/topic:1 race.
  const forumHint = msg?.chat
    ? resolveTelegramMessageForumFlagHint({
        chatType: msg.chat.type,
        isForum: msg.chat.is_forum,
        isTopicMessage: msg.is_topic_message,
      })
    : undefined;
  const cachedForumFlag =
    forumHint === undefined && msg?.chat?.type === "supergroup" && typeof msg.chat.id === "number"
      ? getCachedTelegramForumFlag(msg.chat.id)
      : undefined;
  const threadSpec = msg?.chat
    ? resolveTelegramMessageThreadSpec(msg, forumHint ?? cachedForumFlag)
    : undefined;
  // widget_query omits its topic; the prepared sent-widget origin supplies it.
  const dmThreadId =
    threadSpec?.scope === "dm"
      ? threadSpec.id
      : !msg && update?.widget_query
        ? getPreparedTelegramWidgetQuery(update)?.messageThreadId
        : undefined;
  const threadId =
    threadSpec?.scope === "dm" || dmThreadId !== undefined
      ? shouldUseTelegramDmThreadSession({
          dmThreadId,
          botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
        })
        ? dmThreadId
        : undefined
      : threadSpec?.id;
  if (typeof chatId === "number") {
    return threadId != null ? `telegram:${chatId}:topic:${threadId}` : `telegram:${chatId}`;
  }
  return "telegram:unknown";
}

export function getTelegramSequentialConstraints(
  ctx: TelegramSequentialKeyContext,
): string | string[] {
  const key = getTelegramSequentialKey(ctx);
  const messageKey = getTelegramMessageReactionSequentialKey(ctx);
  if (ctx.update?.message_reaction && messageKey) {
    return messageKey;
  }
  // Scoped reactions read the topic fact recorded by the message update they target.
  // Bridge that exact message without serializing unrelated topics.
  return messageKey ? [key, messageKey] : key;
}
