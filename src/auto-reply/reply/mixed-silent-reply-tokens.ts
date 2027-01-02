import { findMarkdownCodeSpans } from "../../../packages/markdown-core/src/markdown-code-regions.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../tokens.js";

const MODEL_FRAMING_MARKER_RE =
  /^(?:<\|[^\s|<>]{0,32}\|>|<｜[^\s｜<>]{0,32}｜>|<\|(?:thought|channel|turn)>|<(?:thought|channel|turn)\|>)/iu;
const HALF_MARKERS = ["<thought|>", "<channel|>", "<turn|>"];

type FramingScan = {
  rest: string;
  index: number;
  framed: boolean;
  codeOwned: boolean;
};

function consumeFramingMarkers(
  text: string,
  codeSpans: Array<[number, number]>,
  start = 0,
): FramingScan {
  let index = start;
  let framed = false;
  for (;;) {
    while (index < text.length && /\s/u.test(text.charAt(index))) {
      index++;
    }
    const codeOwned = codeSpans.some(
      ([spanStart, spanEnd]) => index >= spanStart && index < spanEnd,
    );
    const marker = codeOwned ? undefined : MODEL_FRAMING_MARKER_RE.exec(text.slice(index))?.[0];
    if (!marker) {
      return { rest: text.slice(index), index, framed, codeOwned };
    }
    framed = true;
    index += marker.length;
  }
}

function codeSpansFor(text: string): Array<[number, number]> {
  return /[`~\t]| {4}/u.test(text) ? findMarkdownCodeSpans(text) : [];
}

function isIncompleteFramingMarker(text: string): boolean {
  const candidate = text.toLowerCase();
  return (
    /^<\|[^\s|<>]{0,32}\|?$/u.test(candidate) ||
    /^<｜[^\s｜<>]{0,32}｜?$/u.test(candidate) ||
    HALF_MARKERS.some((marker) => marker.startsWith(candidate))
  );
}

export function isModelFramedSilentReplyText(text?: string): boolean {
  if (isSilentReplyText(text)) {
    return true;
  }
  if (!text || text.length > 256) {
    return false;
  }
  const codeSpans = codeSpansFor(text);
  const leading = consumeFramingMarkers(text, codeSpans);
  if (
    leading.codeOwned ||
    !leading.framed ||
    leading.rest.slice(0, SILENT_REPLY_TOKEN.length).toUpperCase() !== SILENT_REPLY_TOKEN
  ) {
    return false;
  }
  const trailing = consumeFramingMarkers(
    text,
    codeSpans,
    leading.index + SILENT_REPLY_TOKEN.length,
  );
  return !trailing.codeOwned && trailing.rest === "";
}

export function couldBeModelFramedSilentReplyText(text: string): boolean {
  if (text.length > 256) {
    return false;
  }
  const codeSpans = codeSpansFor(text);
  const leading = consumeFramingMarkers(text, codeSpans);
  if (leading.codeOwned) {
    return false;
  }
  if (!leading.rest) {
    return leading.framed;
  }
  if (!leading.framed) {
    return isIncompleteFramingMarker(leading.rest);
  }
  if (isIncompleteFramingMarker(leading.rest)) {
    return true;
  }
  const candidate = leading.rest.toUpperCase();
  if (candidate.length <= SILENT_REPLY_TOKEN.length) {
    return SILENT_REPLY_TOKEN.startsWith(candidate);
  }
  if (!candidate.startsWith(SILENT_REPLY_TOKEN)) {
    return false;
  }
  const trailing = consumeFramingMarkers(
    text,
    codeSpans,
    leading.index + SILENT_REPLY_TOKEN.length,
  );
  return !trailing.codeOwned && (trailing.rest === "" || isIncompleteFramingMarker(trailing.rest));
}

export function stripMixedSilentReplyTokens(text: string): string | null {
  const prefix = `${SILENT_REPLY_TOKEN}\n`;
  return text.slice(0, prefix.length).toUpperCase() === prefix ? text.slice(prefix.length) : null;
}

const TRAILING_SILENT_REPLY_LINE = /[\r\n](\s*)(NO_REPLY)\s*$/iu;

export function stripTrailingSilentReplyLine(text: string): string {
  const match = TRAILING_SILENT_REPLY_LINE.exec(text);
  if (!match) {
    return text;
  }
  const indent = match[1] ?? "";
  const tokenIndex = match.index + 1 + indent.length;
  if (
    (/[\t]| {4}/u.test(indent) || /```|~~~/u.test(text)) &&
    codeSpansFor(text).some(([start, end]) => tokenIndex >= start && tokenIndex < end)
  ) {
    return text;
  }
  return text.slice(0, match.index);
}
