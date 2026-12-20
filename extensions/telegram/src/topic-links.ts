import { parseStrictInteger, parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";

export function telegramForumLinkId(chatId: string) {
  const id = parseStrictInteger(chatId);
  if (id == null || id < -1_997_852_516_352 || id > -1_000_000_000_001) {
    return undefined;
  }
  return String(-id - 1_000_000_000_000);
}

const topicLink =
  /^(?:https:\/\/)?t\.me\/(?:c\/([1-9]\d*)|([a-zA-Z0-9_]+))\/([1-9]\d*)(?:\/([1-9]\d*)|\?thread=([1-9]\d*))?$/;

export function parseTelegramTopicImport(value: string, chatId: string, username?: string) {
  if (/^[1-9]\d*$/.test(value)) {
    return parseStrictPositiveInteger(value);
  }
  const link = topicLink.exec(value);
  if (!link || !chatId.startsWith("-")) {
    return undefined;
  }
  const [, channel, handle, first, message, thread] = link;
  if (
    channel
      ? channel !== telegramForumLinkId(chatId)
      : !handle || handle.toLowerCase() !== username?.toLowerCase()
  ) {
    return undefined;
  }
  if (!parseStrictPositiveInteger(first) || (message && !parseStrictPositiveInteger(message))) {
    return undefined;
  }
  return parseStrictPositiveInteger(thread ?? first);
}
