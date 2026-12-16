import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export const SESSION_TITLE_SOURCE_MAX_CHARS = 1_000;

export function isOrdinaryTitleMessage(text: string): boolean {
  const value = text.trimStart();
  return Boolean(value) && !value.startsWith("/") && !value.startsWith("!");
}

export function titleLookupText(
  text: string | undefined,
  attachments?: readonly { mimeType?: string; type?: string }[],
  titleLinkChars?: number,
) {
  if (
    !text ||
    !isOrdinaryTitleMessage(text) ||
    text.trimStart().startsWith(">") ||
    attachments?.some(
      (item) => item.type === "image" || item.mimeType?.toLowerCase().startsWith("image/"),
    )
  ) {
    return undefined;
  }
  if (!titleLinkChars) {
    return undefined;
  }
  if (titleLinkChars === SESSION_TITLE_SOURCE_MAX_CHARS) {
    return truncateSessionTitleInput(text);
  }
  if (titleLinkChars < text.length && !text.startsWith("\n\n", titleLinkChars)) {
    return undefined;
  }
  return truncateUtf16Safe(text, titleLinkChars);
}

const githubSubject =
  /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})\/(issues|pull)\/([1-9]\d{0,14})(?=\/?(?:[?#]|[.,:;!?*]*(?:$|[\s<>|"')\]`])|[。，、；：！？]))/i;

export function matchTitleIssueLink(token: string) {
  const match = githubSubject.exec(token);
  if (!match || match[2] === "." || match[2] === ".." || token.startsWith("...", match[0].length)) {
    return null;
  }
  return match;
}

export function truncateSessionTitleInput(
  text: string,
  limit = SESSION_TITLE_SOURCE_MAX_CHARS,
): string {
  const prefix = truncateUtf16Safe(text, limit);
  if (prefix.length === text.length || /[\s<>|"')\]`]/u.test(text.charAt(prefix.length))) {
    return prefix;
  }
  const clipped = /\bhttps:\/\/github\.com\/[^\s<>|"')\]`]*$/iu.exec(prefix);
  if (!clipped) {
    return prefix;
  }
  const match = matchTitleIssueLink(text.slice(clipped.index));
  if (match && clipped.index + match[0].length <= prefix.length) {
    return prefix.slice(0, clipped.index + match[0].length);
  }
  return matchTitleIssueLink(clipped[0]) ? prefix.slice(0, clipped.index).trimEnd() : prefix;
}

export function submittedTitleLinkChars(typed: string, combined: string) {
  if (!/https:\/\/github\.com\//iu.test(combined)) {
    return undefined;
  }
  const prefix = typed.trim();
  return prefix && (combined === prefix || combined.startsWith(`${prefix}\n\n`))
    ? Math.min(prefix.length, SESSION_TITLE_SOURCE_MAX_CHARS)
    : 0;
}
