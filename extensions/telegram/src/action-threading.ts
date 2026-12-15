import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseTelegramThreadId } from "./outbound-params.js";
import { parseTelegramTarget } from "./targets.js";

export function resolveTelegramAutoThreadId(params: {
  to: string;
  toolContext?: { currentThreadTs?: string; currentChannelId?: string };
}): string | undefined {
  const context = params.toolContext;
  const threadId = parseStrictPositiveInteger(parseTelegramThreadId(context?.currentThreadTs));
  if (!context?.currentThreadTs || !context.currentChannelId || threadId === undefined) {
    return undefined;
  }
  const parsedTo = parseTelegramTarget(params.to);
  if (parsedTo.messageThreadId != null) {
    return undefined;
  }
  const parsedChannel = parseTelegramTarget(context.currentChannelId);
  const targetChatId = normalizeLowercaseStringOrEmpty(parsedTo.chatId);
  if (targetChatId !== normalizeLowercaseStringOrEmpty(parsedChannel.chatId)) {
    return undefined;
  }
  // A chat-scoped thread token (for example "1234:42") may only be inherited by
  // the chat it was scoped to; account markers such as "telegram-account-b" are
  // not scoped tokens and never reach this point.
  const scopedThread = parseTelegramTarget(context.currentThreadTs);
  if (
    scopedThread.messageThreadId != null &&
    targetChatId !== normalizeLowercaseStringOrEmpty(scopedThread.chatId)
  ) {
    return undefined;
  }
  return String(threadId);
}
