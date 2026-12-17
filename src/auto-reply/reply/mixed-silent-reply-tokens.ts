import { SILENT_REPLY_TOKEN } from "../tokens.js";

export function stripMixedSilentReplyTokens(text: string): string | null {
  const prefix = `${SILENT_REPLY_TOKEN}\n`;
  return text.slice(0, prefix.length).toUpperCase() === prefix ? text.slice(prefix.length) : null;
}
