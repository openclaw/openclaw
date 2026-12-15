import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseTelegramTarget } from "./targets.js";

export function resolveTelegramAutoThreadId(params: {
  to: string;
  toolContext?: { currentThreadTs?: string; currentChannelId?: string };
}): string | undefined {
  const context = params.toolContext;
  if (
    !context?.currentThreadTs ||
    !context.currentChannelId ||
    parseStrictPositiveInteger(context.currentThreadTs) === undefined
  ) {
    return undefined;
  }
  const parsedTo = parseTelegramTarget(params.to);
  if (parsedTo.messageThreadId != null) {
    return undefined;
  }
  const parsedChannel = parseTelegramTarget(context.currentChannelId);
  return normalizeLowercaseStringOrEmpty(parsedTo.chatId) ===
    normalizeLowercaseStringOrEmpty(parsedChannel.chatId)
    ? context.currentThreadTs
    : undefined;
}
