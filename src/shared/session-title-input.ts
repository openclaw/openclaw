import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export const SESSION_TITLE_SOURCE_MAX_CHARS = 1_000;

export function truncateSessionTitleInput(
  text: string,
  limit = SESSION_TITLE_SOURCE_MAX_CHARS,
): string {
  const prefix = truncateUtf16Safe(text, limit);
  if (prefix.length === text.length || /[\s<>|"')\]`]/u.test(text.charAt(prefix.length))) {
    return prefix;
  }
  const clipped = /\bhttps:\/\/github\.com\/[^\s<>|"')\]`]*$/iu.exec(prefix);
  return clipped ? prefix.slice(0, clipped.index).trimEnd() : prefix;
}
