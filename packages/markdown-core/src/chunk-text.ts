import {
  createGraphemeChunkEndFinder,
  skipWhitespaceGraphemes,
} from "@openclaw/normalization-core/grapheme";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { scanParenAwareBreakpoints } from "./text-breakpoints.js";

export { avoidTrailingHighSurrogateBreak } from "@openclaw/normalization-core/utf16-slice";

export function normalizeChunkLimit(limit: number): number {
  if (Number.isNaN(limit)) {
    return 0;
  }
  return Number.isFinite(limit) && limit > 0 ? resolveIntegerOption(limit, 1, { min: 1 }) : limit;
}

export type TextChunkRange = {
  start: number;
  end: number;
};

export type ChunkTextRangesOptions = {
  limit: number;
  mode?: "hard" | "preferred";
};

function findPreferredRangeEnd(text: string, start: number, end: number): number | undefined {
  const slice = text.slice(start, end);
  const firstNewline = slice.indexOf("\n");
  if (firstNewline >= 0) {
    const paragraphs = /\n[\t ]*\n+/g;
    paragraphs.lastIndex = firstNewline;
    let paragraphEnd: number | undefined;
    while (paragraphs.test(slice)) {
      paragraphEnd = paragraphs.lastIndex;
    }
    return start + (paragraphEnd ?? slice.lastIndexOf("\n") + 1);
  }

  for (let index = end - 1; index > start; index -= 1) {
    if (/\s/.test(text.charAt(index))) {
      return index + 1;
    }
  }
  return undefined;
}

export function chunkTextRanges(text: string, options: ChunkTextRangesOptions): TextChunkRange[] {
  if (!text) {
    return [];
  }
  const normalizedLimit = normalizeChunkLimit(options.limit);
  if (normalizedLimit <= 0 || text.length <= normalizedLimit) {
    return [{ start: 0, end: text.length }];
  }

  const findEnd = createGraphemeChunkEndFinder(text);
  const ranges: TextChunkRange[] = [];
  let start = 0;
  while (start < text.length) {
    const maxEnd = Math.min(text.length, start + normalizedLimit);
    const preferredEnd =
      options.mode === "preferred" && maxEnd < text.length
        ? findPreferredRangeEnd(text, start, maxEnd)
        : undefined;
    const end = findEnd(start, maxEnd, preferredEnd);
    ranges.push({ start, end });
    start = end;
  }
  return ranges;
}

export function chunkText(text: string, limit: number): string[] {
  const normalizedLimit = normalizeChunkLimit(limit);
  if (!text) {
    return [];
  }
  if (normalizedLimit <= 0 || text.length <= normalizedLimit) {
    return [text];
  }

  const findEnd = createGraphemeChunkEndFinder(text);
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text.length - cursor <= normalizedLimit) {
      chunks.push(text.slice(cursor));
      break;
    }
    const windowEnd = Math.min(text.length, cursor + normalizedLimit);
    const window = text.slice(cursor, windowEnd);
    const { lastNewline, lastWhitespace } = scanParenAwareBreakpoints(window, 0, window.length);
    const breakOffset = lastNewline > 0 ? lastNewline : lastWhitespace;
    const end = findEnd(cursor, windowEnd, cursor + breakOffset);
    chunks.push(text.slice(cursor, end));
    cursor = skipWhitespaceGraphemes(text, end);
  }
  return chunks;
}
