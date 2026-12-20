import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../tokens.js";

const MODEL_FRAMING_MARKER_RE =
  /^(?:<\|[^\s|<>]{0,32}\|>|<｜[^\s｜<>]{0,32}｜>|<\|(?:thought|channel|turn)>|<(?:thought|channel|turn)\|>)/iu;
const HALF_MARKERS = ["<thought|>", "<channel|>", "<turn|>"];

function consumeFramingMarkers(text: string): { rest: string; framed: boolean } {
  let rest = text.trimStart();
  let framed = false;
  for (;;) {
    const marker = MODEL_FRAMING_MARKER_RE.exec(rest)?.[0];
    if (!marker) {
      return { rest, framed };
    }
    framed = true;
    rest = rest.slice(marker.length).trimStart();
  }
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
  if (!text || text.length > 256 || text.trimStart().startsWith("`")) {
    return false;
  }
  const leading = consumeFramingMarkers(text);
  if (
    !leading.framed ||
    leading.rest.slice(0, SILENT_REPLY_TOKEN.length).toUpperCase() !== SILENT_REPLY_TOKEN
  ) {
    return false;
  }
  const trailing = consumeFramingMarkers(leading.rest.slice(SILENT_REPLY_TOKEN.length));
  return trailing.rest === "";
}

export function couldBeModelFramedSilentReplyText(text: string): boolean {
  if (text.length > 256 || text.trimStart().startsWith("`")) {
    return false;
  }
  const leading = consumeFramingMarkers(text);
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
  const trailing = consumeFramingMarkers(leading.rest.slice(SILENT_REPLY_TOKEN.length));
  return trailing.rest === "" || isIncompleteFramingMarker(trailing.rest);
}

export function stripMixedSilentReplyTokens(text: string): string | null {
  const prefix = `${SILENT_REPLY_TOKEN}\n`;
  return text.slice(0, prefix.length).toUpperCase() === prefix ? text.slice(prefix.length) : null;
}
