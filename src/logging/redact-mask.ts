import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { RedactionEdit } from "./redact-edit-composition.js";

const DEFAULT_REDACT_MIN_LENGTH = 18;
const DEFAULT_REDACT_KEEP_START = 6;
const DEFAULT_REDACT_KEEP_END = 4;
const SECRET_VALUE_TRAILING_DELIMITER_RE = /(["'`,;)}\]]+)$/u;
const SECRET_VALUE_SUFFIX_RE = /^["'`,;)}\]]*$/u;
const SECRET_VALUE_QUOTE_CHARS = new Set(['"', "'", "`"]);

export function maskToken(token: string): string {
  if (token.length < DEFAULT_REDACT_MIN_LENGTH) {
    return "***";
  }
  const start = sliceUtf16Safe(token, 0, DEFAULT_REDACT_KEEP_START);
  const end = sliceUtf16Safe(token, -DEFAULT_REDACT_KEEP_END);
  return `${start}…${end}`;
}

export function splitSecretValueForMask(token: string) {
  const openingQuote = token[0] ?? "";
  const contentStart = SECRET_VALUE_QUOTE_CHARS.has(openingQuote) ? 1 : 0;
  if (contentStart) {
    const closingQuoteIndex = token.lastIndexOf(openingQuote);
    if (closingQuoteIndex > 0) {
      const suffix = token.slice(closingQuoteIndex + 1);
      if (SECRET_VALUE_SUFFIX_RE.test(suffix)) {
        return {
          maskable: token.slice(1, closingQuoteIndex),
          suffix,
          maskStart: 0,
          maskEnd: closingQuoteIndex + 1,
        };
      }
    }
  }

  const content = token.slice(contentStart);
  const trailingDelimiter = content.match(SECRET_VALUE_TRAILING_DELIMITER_RE)?.[1] ?? "";
  const maskable =
    trailingDelimiter && trailingDelimiter.length < content.length
      ? content.slice(0, -trailingDelimiter.length)
      : content;
  return {
    maskable,
    suffix: maskable === content ? "" : trailingDelimiter,
    maskStart: 0,
    maskEnd: contentStart + maskable.length,
  };
}

export function maskSecretValue(token: string): string {
  const { maskable, suffix } = splitSecretValueForMask(token);
  return `${maskToken(maskable)}${suffix}`;
}

const FORM_BODY_LINE_BREAK_SPLIT_RE = /(\r\n|\r|\n)/u;
const FORM_BODY_LINE_BREAK_SEGMENT_RE = /^(?:\r\n|\r|\n)$/u;

export type SensitiveAssignmentKind = "form" | "url" | "encoded" | "context";

export type PreparationEditSink = (edits: RedactionEdit[]) => void;

export function createFormMasking(
  visitSensitiveAssignments: (
    text: string,
    kind: SensitiveAssignmentKind,
    visit: (start: number, end: number, maskable: string) => void,
  ) => void,
  formBody: RegExp,
  formBodySubstring: RegExp,
) {
  function redactAssignmentValues(
    text: string,
    kind: SensitiveAssignmentKind,
    onEdits?: PreparationEditSink,
  ): string {
    const parts: string[] = [];
    const edits: RedactionEdit[] = [];
    let cursor = 0;
    visitSensitiveAssignments(text, kind, (start, end, maskable) => {
      const replacement = kind === "url" ? maskToken(maskable) : "***";
      parts.push(text.slice(cursor, start), replacement);
      if (onEdits) {
        edits.push({ start, end, replacement });
      }
      cursor = end;
    });
    if (edits.length > 0) {
      onEdits?.(edits);
    }
    return parts.length > 0 ? parts.join("") + text.slice(cursor) : text;
  }

  function redactFormBodyLine(text: string, onEdits?: PreparationEditSink): string {
    if (!text.includes("=")) {
      return text;
    }
    const contextRedacted = redactAssignmentValues(
      redactAssignmentValues(text, "encoded", onEdits),
      "context",
      onEdits,
    );
    if (!contextRedacted.includes("&")) {
      return contextRedacted;
    }
    if (formBody.test(contextRedacted)) {
      return redactAssignmentValues(contextRedacted, "form", onEdits);
    }
    const substringEdits: RedactionEdit[] = [];
    const redacted = contextRedacted.replace(
      formBodySubstring,
      (match, prefix: string, body: string, offset: number) => {
        const redactedBody = redactAssignmentValues(
          body,
          "form",
          onEdits
            ? (edits) => {
                for (const edit of edits) {
                  substringEdits.push({
                    ...edit,
                    start: offset + prefix.length + edit.start,
                    end: offset + prefix.length + edit.end,
                  });
                }
              }
            : undefined,
        );
        return redactedBody === body ? match : `${prefix}${redactedBody}`;
      },
    );
    if (substringEdits.length > 0) {
      onEdits?.(substringEdits);
    }
    return redactAssignmentValues(
      redactAssignmentValues(redacted, "encoded", onEdits),
      "context",
      onEdits,
    );
  }

  function redactFormBody(text: string, onEdits?: PreparationEditSink): string {
    // Every form grammar requires a literal assignment separator, including encoded keys.
    if (!text.includes("=")) {
      return text;
    }
    if (FORM_BODY_LINE_BREAK_SPLIT_RE.test(text)) {
      let offset = 0;
      return text
        .split(FORM_BODY_LINE_BREAK_SPLIT_RE)
        .map((segment) => {
          const result = FORM_BODY_LINE_BREAK_SEGMENT_RE.test(segment)
            ? segment
            : redactFormBodyLine(
                segment,
                onEdits
                  ? (edits) =>
                      onEdits(
                        edits.map((edit) => ({
                          ...edit,
                          start: offset + edit.start,
                          end: offset + edit.end,
                        })),
                      )
                  : undefined,
              );
          offset += result.length;
          return result;
        })
        .join("");
    }
    return redactFormBodyLine(text, onEdits);
  }

  return { redactAssignmentValues, redactFormBody };
}
