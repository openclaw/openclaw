import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { findExternalContentFrames } from "./external-content-frames.js";

export const MAX_TOOL_ERROR_TEXT_CHARS = 8_000;

function keepToolErrorTextEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const reserved = `\n\n[... ${text.length} chars omitted]\n\n`.length;
  const kept = Math.max(0, maxChars - reserved);
  const tailChars = Math.floor(kept * 0.3);
  const head = sliceUtf16Safe(text, 0, kept - tailChars);
  const tail = tailChars > 0 ? sliceUtf16Safe(text, -tailChars) : "";
  return `${head}\n\n[... ${text.length - head.length - tail.length} chars omitted]\n\n${tail}`;
}

export function boundToolErrorText(text: string, maxChars = MAX_TOOL_ERROR_TEXT_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  const segments: Array<{ text: string; marker: boolean }> = [];
  let markerChars = 0;
  let at = 0;
  for (const frame of findExternalContentFrames(text)) {
    const open = text.slice(frame.start, frame.bodyStart);
    const close = text.slice(frame.bodyEnd, frame.end);
    if (markerChars + open.length + close.length > maxChars / 2) {
      const omitted = `\n\n[... ${text.length - at} chars omitted]`;
      segments.push({ text: omitted, marker: true });
      markerChars += omitted.length;
      at = text.length;
      break;
    }
    segments.push(
      { text: text.slice(at, frame.start), marker: false },
      { text: open, marker: true },
      { text: text.slice(frame.bodyStart, frame.bodyEnd), marker: false },
      { text: close, marker: true },
    );
    markerChars += open.length + close.length;
    at = frame.end;
  }
  segments.push({ text: text.slice(at), marker: false });
  let remainingChars = maxChars - markerChars;
  const shares = new Map<(typeof segments)[number], string>();
  const cuttable = segments
    .filter((segment) => !segment.marker)
    .toSorted((left, right) => left.text.length - right.text.length);
  for (const [index, segment] of cuttable.entries()) {
    const kept = keepToolErrorTextEnds(
      segment.text,
      Math.max(0, Math.floor(remainingChars / (cuttable.length - index))),
    );
    shares.set(segment, kept);
    remainingChars -= kept.length;
  }
  return segments.map((segment) => shares.get(segment) ?? segment.text).join("");
}
