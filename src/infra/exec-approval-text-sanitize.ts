import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
// Escape spoofing characters while preserving ASCII spaces and valid astral code points;
// Unicode mode makes Cs match only unpaired surrogate units.
const EXEC_APPROVAL_INVISIBLE_CHAR_REGEX =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u115F\u1160\u3164\uFFA0]/gu;
// Bound display work and output for oversized commands.
const EXEC_APPROVAL_MAX_INPUT = 256 * 1024;
const EXEC_APPROVAL_MAX_OUTPUT = 16 * 1024;
const EXEC_APPROVAL_TRUNCATION_MARKER = "…[truncated]";
const EXEC_APPROVAL_OVERSIZED_MARKER =
  "[exec approval command exceeds display size limit; full text suppressed]";
const EXEC_APPROVAL_WARNING_OVERSIZED_MARKER =
  "[exec approval warning exceeds display size limit; full text suppressed]";

function escapeApprovalCodePoint(char: string): string {
  return `\\u{${char.codePointAt(0)?.toString(16).toUpperCase() ?? "FFFD"}}`;
}

/** Complete, already reviewer-safe evidence. Unlike previews, this never drops text. */
export function escapeApprovalReviewText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, (char) =>
      char === "\n" ? "\n" : escapeApprovalCodePoint(char),
    );
}

/** Sanitized approval text plus size-cap status for callers that need UI affordances. */
export type SanitizedExecApprovalDisplayText = {
  /** Spoof-resistant command or warning text for an approval prompt. */
  text: string;
  /** True when sanitized output exceeded the display cap and was shortened. */
  truncated: boolean;
  /** True when raw input exceeded the hard cap and was replaced with a fixed marker. */
  oversized: boolean;
};

function sanitizeExecApprovalDisplayTextInternal(
  commandText: string,
  options?: { preserveLineBreaks?: boolean; oversizedMarker?: string },
): SanitizedExecApprovalDisplayText {
  if (commandText.length > EXEC_APPROVAL_MAX_INPUT) {
    return {
      text: options?.oversizedMarker ?? EXEC_APPROVAL_OVERSIZED_MARKER,
      truncated: false,
      oversized: true,
    };
  }
  const text = commandText.replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, (char) =>
    options?.preserveLineBreaks && char === "\n" ? "\n" : escapeApprovalCodePoint(char),
  );
  if (text.length <= EXEC_APPROVAL_MAX_OUTPUT) {
    return { text, truncated: false, oversized: false };
  }
  return {
    text: truncateUtf16Safe(text, EXEC_APPROVAL_MAX_OUTPUT) + EXEC_APPROVAL_TRUNCATION_MARKER,
    truncated: true,
    oversized: false,
  };
}

/** Sanitizes exec command text for approval UI without exposing status metadata. */
export function sanitizeExecApprovalDisplayText(commandText: string): string {
  return sanitizeExecApprovalDisplayTextInternal(commandText).text;
}

/** Card and grant lists apply a shorter UTF-16-safe budget after sanitization. */
export function boundExecApprovalVisibleText(text: string, maxChars: number): string {
  return truncateUtf16Safe(sanitizeExecApprovalDisplayText(text), maxChars);
}

/**
 * Shortens already-sanitized command text, keeping both ends at grapheme boundaries.
 * The marker counts omitted UTF-16 units, matching the channel display budgets.
 */
export function truncateExecApprovalCommand(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  // Reserve the largest possible count so rounding to whole graphemes cannot overflow.
  const marker = `…[${text.length} chars hidden]…`;
  if (maxChars <= marker.length) {
    return truncateUtf16Safe(marker, Math.max(0, maxChars));
  }
  const budget = maxChars - marker.length;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  const headEnd = segments.containing(Math.ceil(budget / 2))!.index;
  const tailOffset = text.length - Math.floor(budget / 2);
  const tailSegment = segments.containing(tailOffset);
  const tailStart =
    tailSegment && tailSegment.index < tailOffset
      ? tailSegment.index + tailSegment.segment.length
      : tailOffset;
  return `${text.slice(0, headEnd)}…[${tailStart - headEnd} chars hidden]…${text.slice(tailStart)}`;
}

/**
 * Sanitizes exec command text for approval UI and reports whether size caps changed it.
 */
export function sanitizeExecApprovalDisplayTextWithStatus(
  commandText: string,
): SanitizedExecApprovalDisplayText {
  return sanitizeExecApprovalDisplayTextInternal(commandText);
}

/**
 * Sanitizes warning prose for approval UI while preserving real line boundaries.
 */
export function sanitizeExecApprovalWarningText(warningText: string): string {
  return sanitizeExecApprovalWarningTextWithStatus(warningText).text;
}

/** Sanitizes warning prose and reports whether display bounds suppressed any content. */
export function sanitizeExecApprovalWarningTextWithStatus(
  warningText: string,
): SanitizedExecApprovalDisplayText {
  // JSON strings may contain Unicode separators. Keep them visible as escapes.
  return sanitizeExecApprovalDisplayTextInternal(warningText.replace(/\r\n?/g, "\n"), {
    preserveLineBreaks: true,
    oversizedMarker: EXEC_APPROVAL_WARNING_OVERSIZED_MARKER,
  });
}

/** Checks the existing approval code-point cap without materializing every character. */
export function exceedsApprovalTextLimit(value: string, maxLength: number): boolean {
  // A code point occupies one or two UTF-16 units. Bounds settle ordinary short
  // values immediately; the remaining scan stops as soon as rejection is certain.
  if (value.length <= maxLength) {
    return false;
  }
  if (value.length > maxLength * 2) {
    return true;
  }
  let remaining = maxLength;
  for (const _ of value) {
    if (--remaining < 0) {
      return true;
    }
  }
  return false;
}
