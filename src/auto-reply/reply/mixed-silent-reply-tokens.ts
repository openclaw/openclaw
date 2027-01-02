const LEADING_SILENT_REPLY_LINE = /^NO_REPLY(?:\r\n|\r(?!$)|\n)/iu;

export function stripMixedSilentReplyTokens(text: string): string | null {
  const match = LEADING_SILENT_REPLY_LINE.exec(text);
  return match ? text.slice(match[0].length) : null;
}
