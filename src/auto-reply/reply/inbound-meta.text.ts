import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  sliceUtf16Safe,
  truncateUtf16Safe,
  truncateWithMarker,
} from "@openclaw/normalization-core/utf16-slice";
import {
  MAX_CONTEXT_JSON_STRING_CHARS,
  neutralizeMarkdownFences,
} from "./channel-prompt-context.js";

export const MAX_UNTRUSTED_TRANSCRIPT_FIELD_CHARS = 500;

export function normalizePromptMetadataString(value: unknown): string | undefined {
  return normalizeOptionalString(value)?.replaceAll("\u0000", "") || undefined;
}

export function normalizePromptMetadataStringArray(
  value: string[] | undefined,
): string[] | undefined {
  const normalized = value
    ?.map(normalizePromptMetadataString)
    .filter((entry): entry is string => Boolean(entry));
  return normalized?.length ? normalized : undefined;
}

export function sanitizePromptBody(value: unknown): string | undefined {
  return typeof value === "string" ? value.replaceAll("\u0000", "") || undefined : undefined;
}

const HEAD_TAIL_OMISSION_MARKER = "…[omitted]…";
export function clipHistoryPart(
  body: string,
  start: number,
  total: number,
  maxChars = MAX_CONTEXT_JSON_STRING_CHARS,
) {
  if (total <= maxChars) {
    return { body };
  }
  if (maxChars < HEAD_TAIL_OMISSION_MARKER.length) {
    return {
      body: truncateUtf16Safe(body, Math.max(0, maxChars - start)),
      omission: "hidden" as const,
    };
  }
  const available = maxChars - HEAD_TAIL_OMISSION_MARKER.length;
  const headChars = Math.floor(available * 0.6);
  const tailChars = available - headChars;
  const tail = total - tailChars;
  const marked = start <= headChars && start + body.length >= headChars;
  return {
    body:
      truncateUtf16Safe(body, Math.max(0, headChars - start)) +
      (marked ? HEAD_TAIL_OMISSION_MARKER : "") +
      sliceUtf16Safe(body, Math.max(0, tail - start)),
    omission: marked
      ? ("marked" as const)
      : start > headChars && start < tail
        ? ("hidden" as const)
        : undefined,
  };
}

export function truncateBodyHeadTail(body: string): string {
  return body.length <= MAX_CONTEXT_JSON_STRING_CHARS
    ? body
    : clipHistoryPart(body, 0, body.length).body;
}

export function sanitizeTranscriptText(
  value: unknown,
  kind: "field" | "body" = "field",
): string | undefined {
  const body = sanitizePromptBody(value);
  if (!body) {
    return undefined;
  }
  const truncated =
    kind === "body"
      ? truncateBodyHeadTail(body)
      : truncateWithMarker(body, MAX_UNTRUSTED_TRANSCRIPT_FIELD_CHARS, {
          marker: "…[truncated]",
          reserve: 14,
          trimEnd: true,
        });
  const sanitized = neutralizeMarkdownFences(truncated).replace(/\s+/g, " ").trim();
  return kind === "body" ? sanitized || undefined : sanitized;
}
