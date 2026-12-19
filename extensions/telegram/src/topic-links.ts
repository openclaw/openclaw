import { parseStrictInteger } from "openclaw/plugin-sdk/number-runtime";

export function telegramForumLinkId(chatId: string) {
  const id = parseStrictInteger(chatId);
  if (id == null || id < -1_997_852_516_352 || id > -1_000_000_000_001) {
    return undefined;
  }
  return String(-id - 1_000_000_000_000);
}
