export const HEARTBEAT_TOKEN = "HEARTBEAT_OK";
export const SILENT_REPLY_TOKEN = "NO_REPLY";

const HARMONY_CHANNEL_MARKER_RE = /^\s*(?:set-thought\s+)?<[\w]*\|[^>]*>\s*$/;
const BOX_DRAWING_HR_ONLY_RE = /^\s*─{3,}\s*$/;

export function isInternalFormattingArtifact(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  return HARMONY_CHANNEL_MARKER_RE.test(text) || BOX_DRAWING_HR_ONLY_RE.test(text);
}

export function isSilentReplyText(text?: string): boolean {
  const trimmed = text?.trim();
  return (
    trimmed?.length === SILENT_REPLY_TOKEN.length && trimmed.toUpperCase() === SILENT_REPLY_TOKEN
  );
}

const MAX_SILENT_REPLY_WRAP_PASSES = 8;

/**
 * Strict companion to {@link isSilentReplyText} for the silent-reply control token wrapped in
 * formatting markup. Production leaks showed a `NO_REPLY` token delivered verbatim when it was
 * wrapped in markdown emphasis, quotes, brackets, blockquote markers, trailing punctuation, or a
 * single-line paired tag (for example `**NO_REPLY**`).
 *
 * Exact predicate — `text` is a wrapped silent reply when ALL of the following hold:
 * 1. it contains exactly one non-blank line (multi-line stacks like `NO_REPLY\nNO_REPLY` are
 *    governed by the existing mixed-token strip rules and are never folded here);
 * 2. the line, read after trimming, repeatedly unwraps (bounded passes) whole-line wrappers only:
 *    leading `>` blockquote markers; leading/trailing runs of up to three `*`, `_`, `~`
 *    emphasis/strike markers; leading/trailing ASCII punctuation `. , ; : ! ?`; paired wrapping
 *    delimiters around the whole remaining string — ASCII and curly quotes, parentheses, square
 *    and curly brackets, guillemets, and CJK brackets — and a single-line paired markup tag
 *    surrounding the whole string, such as `<b>NO_REPLY</b>` or
 *    `<system-reminder>NO_REPLY</system-reminder>`;
 * 3. the fully unwrapped remainder equals `NO_REPLY` case-insensitively.
 *
 * Deliberately NOT treated as silent:
 * - anything with prose left over after unwrapping (`NO_REPLY is a token`, `answer NO_REPLY`);
 * - multi-line text, including stacked token lines, matching the pre-existing contract;
 * - backtick/fence code wrappers: code is inert display content, so a code-wrapped token stays
 *   visible (same rule that keeps `` `<final>NO_REPLY</final>` `` in code visible).
 */
export function isWrappedSilentReplyText(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  const visibleLines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (visibleLines.length !== 1) {
    return false;
  }
  const candidate = unwrapWrappedSilentReplyLine(visibleLines[0] ?? "");
  return (
    candidate.length === SILENT_REPLY_TOKEN.length &&
    candidate.toUpperCase() === SILENT_REPLY_TOKEN
  );
}

const SILENT_REPLY_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["\u00AB", "\u00BB"],
  ["\u3010", "\u3011"],
  ["\u300C", "\u300D"],
  ["\u300E", "\u300F"],
];
const SILENT_REPLY_QUOTE_CHARS = ["\u201C", "\u201D", "\u2018", "\u2019"] as const;
const SILENT_REPLY_LINE_TAG_RE =
  /^<([A-Za-z][A-Za-z0-9-]{0,63})([^<>]{0,256}?)>([\s\S]*)<\/\1\s*>$/i;

function unwrapWrappedSilentReplyLine(line: string): string {
  let candidate = line.trim();
  for (let pass = 0; pass < MAX_SILENT_REPLY_WRAP_PASSES; pass += 1) {
    const before = candidate;
    candidate = candidate.replace(/^>+[ \t]?/, "");
    candidate = candidate.replace(/^[*_~]{1,3}/, "").replace(/[*_~]{1,3}$/, "").trim();
    candidate = candidate.replace(/^[.,;:!?]+|[.,;:!?]+$/g, "").trim();
    candidate = unwrapWrappedSilentReplyPair(candidate);
    const tagMatch = SILENT_REPLY_LINE_TAG_RE.exec(candidate);
    if (tagMatch?.[3]?.trim()) {
      candidate = tagMatch[3].trim();
    }
    if (candidate === before) {
      break;
    }
  }
  return candidate;
}

function unwrapWrappedSilentReplyPair(candidate: string): string {
  for (const [open, close] of SILENT_REPLY_WRAPPER_PAIRS) {
    const inner = sliceWrappedSilentReplyInner(candidate, open, close);
    if (inner) {
      candidate = inner;
    }
  }
  const openQuote = SILENT_REPLY_QUOTE_CHARS.find((quote) => candidate.startsWith(quote));
  if (openQuote) {
    for (const closeQuote of SILENT_REPLY_QUOTE_CHARS) {
      const inner = sliceWrappedSilentReplyInner(candidate, openQuote, closeQuote);
      if (inner) {
        candidate = inner;
        break;
      }
    }
  }
  return candidate;
}

function sliceWrappedSilentReplyInner(
  candidate: string,
  open: string,
  close: string,
): string | undefined {
  if (candidate.length <= open.length + close.length) {
    return undefined;
  }
  if (!candidate.startsWith(open) || !candidate.endsWith(close)) {
    return undefined;
  }
  const inner = candidate.slice(open.length, candidate.length - close.length).trim();
  return inner && inner !== candidate ? inner : undefined;
}
