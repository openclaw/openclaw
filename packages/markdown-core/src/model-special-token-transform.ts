import { findMarkdownCodeRegions as findCodeRegions } from "./markdown-code-regions.js";
import type { parseMarkdownOwnership } from "./reasoning-tag-parser.js";
const MODEL_SPECIAL_TOKEN_RE = /<[|｜][^|｜\s]*[|｜]>/g;

function findLastBlankLine(text: string): number {
  let lastBlank = -1;
  for (const blank of text.matchAll(/(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))/g)) {
    lastBlank = blank.index;
  }
  return lastBlank;
}

export function projectModelSpecialTokens(
  text: string,
  resolveOwnership?: (text: string) => Omit<ReturnType<typeof parseMarkdownOwnership>, "codeSpans">,
): {
  text: string;
  codeOwnershipPending: boolean;
  hasRetainedInlineCode: boolean;
} {
  if (!text) {
    return { text, codeOwnershipPending: false, hasRetainedInlineCode: false };
  }
  MODEL_SPECIAL_TOKEN_RE.lastIndex = 0;
  if (!MODEL_SPECIAL_TOKEN_RE.test(text)) {
    return { text, codeOwnershipPending: false, hasRetainedInlineCode: false };
  }
  MODEL_SPECIAL_TOKEN_RE.lastIndex = 0;

  const ownership = /[`~\t]| {4}/u.test(text) ? resolveOwnership?.(text) : undefined;
  const codeRegions = ownership?.regions ?? findCodeRegions(text);
  const lastBlank = ownership?.definitions.length ? findLastBlankLine(text) : -1;
  let codeOwnershipPending =
    ownership?.definitions.some((definition) => definition.end > lastBlank) ?? false;
  const retainStart = ownership?.retainStart ?? text.length;
  const hasLabelCandidate = ownership?.textSpans.some(
    ([start, end]) =>
      end > retainStart && text.slice(Math.max(start, retainStart), end).includes("["),
  );
  const hasLineBreak = /[\r\n]/.test(text.slice(retainStart));
  let hasRetainedInlineCode = false;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(MODEL_SPECIAL_TOKEN_RE)) {
    const matched = match[0];
    const start = match.index;
    const end = start + matched.length;
    out += text.slice(cursor, start);
    const code = codeRegions.find((region) => start < region.end && end > region.start);
    if (code) {
      out += matched;
      if (!code.block && code.end > retainStart) {
        hasRetainedInlineCode = true;
        codeOwnershipPending ||= hasLabelCandidate || hasLineBreak;
      }
    } else {
      codeOwnershipPending ||=
        text.lastIndexOf("`", end - 1) >= retainStart && text.includes("`", start);
      if (
        /(?:\p{L}|\p{M}|\p{N})$/u.test(out.slice(-2)) &&
        /^[\p{L}\p{N}]/u.test(text.slice(end, end + 2))
      ) {
        out += " ";
      }
    }
    cursor = end;
  }
  out += text.slice(cursor);
  return { text: out, codeOwnershipPending, hasRetainedInlineCode };
}

export function stripModelSpecialTokens(text: string): string {
  return projectModelSpecialTokens(text).text;
}
