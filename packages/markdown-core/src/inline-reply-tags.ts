import { skipHorizontalWhitespace, skipWhitespace } from "../../tool-call-repair/src/grammar.js";
import { findMarkdownCodeRegions } from "./markdown-code-regions.js";

const REPLY_HEAD = /\[\[\s*(reply_to_current|reply_to\s*:)/iy;

const DELIVERY_AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/iuy;

export function matchDeliveryAudioDirectiveEnd(text: string, start: number): number | undefined {
  DELIVERY_AUDIO_TAG_RE.lastIndex = start;
  return DELIVERY_AUDIO_TAG_RE.test(text) ? DELIVERY_AUDIO_TAG_RE.lastIndex : undefined;
}

export function leadingDeliveryDirectiveEnd(
  text: string,
  codeRegions = findMarkdownCodeRegions(text),
  allowLeadingMalformed = false,
): number {
  const readReply = createInlineReplyTagReader(text);
  let offset = 0;
  while (offset < text.length) {
    const start = skipWhitespace(text, offset);
    if (
      !text.startsWith("[[", start) ||
      codeRegions.some((region) => region.start <= start && start < region.end)
    ) {
      break;
    }
    const end =
      matchDeliveryAudioDirectiveEnd(text, start) ?? readReply(start, allowLeadingMalformed)?.end;
    if (end === undefined) {
      break;
    }
    offset = end;
  }
  return offset;
}

function isWhitespace(character: string): boolean {
  return /\s/u.test(character);
}

export function createInlineReplyTagReader(text: string): (
  start: number,
  allowLeadingMalformed?: boolean,
) => {
  start: number;
  end: number;
  id?: string;
  complete: boolean;
} | null {
  let close = -1;
  let contentEnd = -1;
  let lineFeed = -1;
  const leadingStart = skipHorizontalWhitespace(text, 0);

  const closingBracket = (from: number) => {
    if (close < from) {
      const found = text.indexOf("]", from);
      close = found < 0 ? text.length : found;
      contentEnd = close;
      while (contentEnd > 0 && isWhitespace(text.charAt(contentEnd - 1))) {
        contentEnd -= 1;
      }
    }
    return close;
  };

  const firstLineFeed = (from: number) => {
    if (lineFeed < from) {
      const found = text.indexOf("\n", from);
      lineFeed = found < 0 ? text.length : found;
    }
    return lineFeed;
  };

  return (start, allowLeadingMalformed = false) => {
    REPLY_HEAD.lastIndex = start;
    const head = REPLY_HEAD.exec(text);
    if (!head) {
      return null;
    }
    const headEnd = REPLY_HEAD.lastIndex;
    const explicit = head[1]?.endsWith(":") === true;
    const valueStart = skipWhitespace(text, headEnd);

    if (!explicit) {
      if (text.startsWith("]]", valueStart)) {
        return { start, end: valueStart + 2, complete: true };
      }
    } else {
      const end = closingBracket(valueStart);
      if (text.startsWith("]]", end)) {
        if (valueStart < end && firstLineFeed(valueStart) >= contentEnd) {
          return { start, end: end + 2, id: text.slice(valueStart, contentEnd), complete: true };
        }
        if (valueStart === end) {
          for (let cursor = headEnd; cursor < end; cursor += 1) {
            if (text.charAt(cursor) !== "\n") {
              return { start, end: end + 2, id: "", complete: true };
            }
          }
        }
      }
    }

    if (!allowLeadingMalformed || start !== leadingStart) {
      return null;
    }
    if (explicit) {
      if (valueStart === text.length) {
        return { start, end: text.length, complete: false };
      }
      const end = closingBracket(valueStart);
      if (end === text.length || text.charAt(end + 1) === "]") {
        return null;
      }
      for (let cursor = valueStart; cursor < end; cursor += 1) {
        if (text.charAt(cursor) === "\r" || text.charAt(cursor) === "\n") {
          return null;
        }
      }
      return { start, end: skipHorizontalWhitespace(text, end + 1), complete: false };
    }

    const end = skipHorizontalWhitespace(text, headEnd);
    if (text.charAt(end) === "]" && text.charAt(end + 1) !== "]") {
      return { start, end: skipHorizontalWhitespace(text, end + 1), complete: false };
    }
    if (end === text.length || (end > headEnd && !isWhitespace(text.charAt(end)))) {
      return { start, end, complete: false };
    }
    return null;
  };
}
