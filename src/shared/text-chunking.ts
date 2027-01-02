import {
  findGraphemeChunkEnd,
  skipWhitespaceGraphemes,
  trimEndWhitespaceGraphemes,
} from "@openclaw/normalization-core/grapheme";
import { normalizeChunkLimit } from "../../packages/markdown-core/src/chunk-text.js";

const WHITESPACE_RE = /\s/;
const CJK_PUNCTUATION_BREAK_AFTER_RE = /[、。，．！？；：）］｝〉》」』】〕〗〙]/u;

function findLastBreak(window: string, pattern: RegExp, side: "before" | "after"): number {
  if (!pattern.test(window)) {
    return -1;
  }
  for (let index = window.length - 1; index > 0; index--) {
    if (pattern.test(window.charAt(index))) {
      return side === "before" ? index : index + 1;
    }
  }
  return -1;
}

export function splitLongTextLine(
  line: string,
  limit: number,
  options: { preserveWhitespace: boolean },
): string[] {
  const normalizedLimit = normalizeChunkLimit(limit);
  if (normalizedLimit <= 0 || line.length <= normalizedLimit) {
    return [line];
  }
  const chunks: string[] = [];
  let remaining = line;
  while (remaining.length > normalizedLimit) {
    let breakIndex = normalizedLimit;
    if (!options.preserveWhitespace) {
      const window = remaining.slice(0, normalizedLimit);
      breakIndex = findLastBreak(window, WHITESPACE_RE, "before");
      if (breakIndex < 0) {
        breakIndex = findLastBreak(window, CJK_PUNCTUATION_BREAK_AFTER_RE, "after");
      }
    }
    breakIndex = findGraphemeChunkEnd(remaining, 0, normalizedLimit, breakIndex);
    chunks.push(remaining.slice(0, breakIndex));
    remaining = remaining.slice(breakIndex);
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

export function chunkTextByBreakResolver(
  text: string,
  limit: number,
  resolveBreakIndex: (window: string) => number,
): string[] {
  if (!text) {
    return [];
  }
  const normalizedLimit = normalizeChunkLimit(limit);
  if (normalizedLimit <= 0 || text.length <= normalizedLimit) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > normalizedLimit) {
    const window = remaining.slice(0, normalizedLimit);
    const safeBreakIdx = findGraphemeChunkEnd(
      remaining,
      0,
      normalizedLimit,
      resolveBreakIndex(window),
    );
    const chunk = trimEndWhitespaceGraphemes(remaining, safeBreakIdx);
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(skipWhitespaceGraphemes(remaining, safeBreakIdx));
  }
  const finalChunk = trimEndWhitespaceGraphemes(remaining);
  if (finalChunk.length) {
    chunks.push(finalChunk);
  }
  return chunks;
}
