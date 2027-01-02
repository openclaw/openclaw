import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  EXEC_APPROVAL_TRUNCATION_MARKER,
  EXEC_APPROVAL_WARNING_OVERSIZED_MARKER,
} from "./exec-approvals-core.js";

export { EXEC_APPROVAL_WARNING_OVERSIZED_MARKER };

const EXEC_APPROVAL_INVISIBLE_CHAR_REGEX =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u115F\u1160\u3164\uFFA0]/gu;
export const EXEC_APPROVAL_MAX_INPUT = 256 * 1024;
const EXEC_APPROVAL_MAX_OUTPUT = 16 * 1024;
const EXEC_APPROVAL_OVERSIZED_MARKER =
  "[exec approval command exceeds display size limit; full text suppressed]";

function escapeApprovalCodePoint(char: string): string {
  return `\\u{${char.codePointAt(0)?.toString(16).toUpperCase() ?? "FFFD"}}`;
}

export function escapeApprovalReviewJson(text: string): string {
  return text.replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, (char) =>
    char === "\n"
      ? "\n"
      : Array.from(
          { length: char.length },
          (_, index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, "0")}`,
        ).join(""),
  );
}

export function escapeApprovalReviewText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, (char) =>
      char === "\n" ? "\n" : escapeApprovalCodePoint(char),
    );
}

export type SanitizedExecApprovalDisplayText = {
  text: string;
  truncated: boolean;
  oversized: boolean;
};

function sanitizeExecApprovalDisplayTextInternal(
  commandText: string,
  options?: { preserveLineBreaks?: boolean; oversizedMarker?: string; escapeBackslashes?: boolean },
): SanitizedExecApprovalDisplayText {
  if (commandText.length > EXEC_APPROVAL_MAX_INPUT) {
    return {
      text: options?.oversizedMarker ?? EXEC_APPROVAL_OVERSIZED_MARKER,
      truncated: false,
      oversized: true,
    };
  }
  const source = options?.escapeBackslashes
    ? commandText
        .replaceAll("\\", "\\\\")
        .replaceAll(EXEC_APPROVAL_TRUNCATION_MARKER, "\\u{2026}[truncated]")
    : commandText;
  const text = source.replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, (char) =>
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

export function sanitizeExecApprovalDisplayText(commandText: string): string {
  return sanitizeExecApprovalDisplayTextInternal(commandText).text;
}

export function sanitizeExecApprovalDirectory(cwd: string, loginOperation?: string): string {
  return sanitizeExecApprovalDisplayTextWithStatus(cwd, loginOperation).text;
}

export function escapeStandingGrantDirectory(cwd: string): string {
  return sanitizeExecApprovalDisplayTextInternal(cwd, { escapeBackslashes: true })
    .text.replaceAll('"', '\\"')
    .replaceAll(" ", "\\u0020")
    .replaceAll("…", "\\u{2026}");
}

export function boundExecApprovalVisibleText(text: string, maxChars: number): string {
  return truncateUtf16Safe(sanitizeExecApprovalDisplayText(text), maxChars);
}

export function truncateExecApprovalCommand(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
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

export function sanitizeExecApprovalDisplayTextWithStatus(
  commandText: string,
  loginOperation?: string,
): SanitizedExecApprovalDisplayText {
  return sanitizeExecApprovalDisplayTextInternal(commandText, {
    escapeBackslashes: Boolean(loginOperation),
  });
}

export function sanitizeExecApprovalWarningText(warningText: string): string {
  return sanitizeExecApprovalWarningTextWithStatus(warningText).text;
}

export function sanitizeExecApprovalWarningTextWithStatus(
  warningText: string,
): SanitizedExecApprovalDisplayText {
  return sanitizeExecApprovalDisplayTextInternal(warningText.replace(/\r\n?/g, "\n"), {
    preserveLineBreaks: true,
    oversizedMarker: EXEC_APPROVAL_WARNING_OVERSIZED_MARKER,
  });
}

export function exceedsApprovalTextLimit(value: string, maxLength: number): boolean {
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
