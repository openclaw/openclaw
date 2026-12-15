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
  return normalizeLowercaseStringOrEmpty(parsedTo.chatId) ===
    normalizeLowercaseStringOrEmpty(parsedChannel.chatId)
    ? String(threadId)
    : undefined;
}
