import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseFenceSpans } from "../../packages/markdown-core/src/fences.js";

const PARAGRAPH_START = /^\s*$|\n[^\S\n]*\n$/;
const PARAGRAPH_END = /^\s*$|^[^\S\n]*\n[^\S\n]*\n/;

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, "\n");

export function removeSpokenSteeredReplies(
  result: unknown,
  spoken: Iterable<string> | undefined,
): { result: unknown; allSpoken: boolean } | undefined {
  const field = spoken && readResultTextField(result);
  if (!field) {
    return undefined;
  }
  const original = normalizeLineEndings(field.text);
  let text = original;
  for (const reply of spoken) {
    text = removeParagraphs(text, normalizeLineEndings(reply).trim());
  }
  return text === original ? undefined : { result: field.replace(text), allSpoken: !text.trim() };
}

function removeParagraphs(text: string, spoken: string): string {
  if (!spoken) {
    return text;
  }
  const fences = parseFenceSpans(text);
  for (let at = text.indexOf(spoken); at >= 0; at = text.indexOf(spoken, at + 1)) {
    const end = at + spoken.length;
    const before = text.slice(0, at);
    const after = text.slice(end);
    // Only whole code blocks may go; cutting into one would break the remaining Markdown.
    const cutsFence = fences.some(
      (fence) => fence.start < end && fence.end > at && (fence.start < at || fence.end > end),
    );
    if (PARAGRAPH_START.test(before) && PARAGRAPH_END.test(after) && !cutsFence) {
      return `${before.trim() && before}${after.replace(/^\s*\n/, "")}`.trimEnd();
    }
  }
  return text;
}

function readResultTextField(
  result: unknown,
): { text: string; replace: (text: string) => unknown } | undefined {
  if (typeof result === "string") {
    return { text: result, replace: (text) => text };
  }
  const record = asOptionalRecord(result);
  for (const name of ["result", "text"] as const) {
    const value = record?.[name];
    if (typeof value === "string") {
      return { text: value, replace: (text) => ({ ...record, [name]: text }) };
    }
  }
  return undefined;
}
