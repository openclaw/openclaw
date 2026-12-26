import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatReasoningMessage } from "../agents/embedded-agent-utils.js";
import { compactProgressText } from "../shared/text-truncate.js";
import { type CodeRegion, findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import { THINKING_TAG_NAMES } from "../shared/text/reasoning-tags.js";
import { stripInlineDirectiveTagsForDelivery } from "../utils/directive-tags.js";

const REASONING_PROGRESS_TAG_RE =
  /<\s*(\/?)\s*(?:(?:antml:|mm:)?(?:think(?:ing)?|thought)|antthinking)\b[^<>]*>/giu;
const REASONING_PROGRESS_HEADING_RE =
  /^\s*(?:>\s*)?(?:Reasoning:\s*(?:\r?\n|\r)\s*|Thinking\.{0,3}\s*(?:\r?\n|\r)\s*(?:\r?\n|\r)\s*)/i;
const REASONING_PROGRESS_TAG_PREFIXES = THINKING_TAG_NAMES.flatMap((name) => [
  `<${name}`,
  `</${name}`,
]);

function collapseReasoningWhitespace(text: string): string {
  return text.replace(/\s{2,}|[^\S ]/g, " ").trim();
}

function normalizeReasoningProgressLine(text: string): string {
  const reasoningText = readReasoningProgressTextOutsideCode(text);
  if (reasoningText === undefined) {
    return "";
  }
  return collapseReasoningWhitespace(
    stripReasoningProgressTagsOutsideCode(reasoningText).replace(REASONING_PROGRESS_HEADING_RE, ""),
  );
}

function readReasoningProgressTextOutsideCode(text: string): string | undefined {
  if (isPartialReasoningProgressTagPrefix(text)) {
    return undefined;
  }
  let codeRegions: CodeRegion[] | undefined;
  let hasTags = false;
  let inReasoning = false;
  let cursor = 0;
  const chunks: string[] = [];
  for (const match of text.matchAll(REASONING_PROGRESS_TAG_RE)) {
    const offset = match.index;
    if (isInsideCode(offset, (codeRegions ??= findCodeRegions(text)))) {
      continue;
    }
    hasTags = true;
    if (inReasoning) {
      chunks.push(text.slice(cursor, offset));
    }
    inReasoning = !match[1];
    cursor = offset + match[0].length;
  }
  if (!hasTags) {
    return text;
  }
  if (inReasoning) {
    chunks.push(text.slice(cursor));
  }
  return chunks.join("").trim();
}

function isPartialReasoningProgressTagPrefix(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("<") || trimmed.includes(">")) {
    return false;
  }
  const normalized = trimmed.toLowerCase();
  return REASONING_PROGRESS_TAG_PREFIXES.some(
    (prefix) => prefix.startsWith(normalized) || normalized.startsWith(prefix),
  );
}

function stripReasoningProgressTagsOutsideCode(text: string): string {
  let codeRegions: CodeRegion[] | undefined;
  return text.replace(REASONING_PROGRESS_TAG_RE, (match, _closing: string, offset: number) =>
    isInsideCode(offset, (codeRegions ??= findCodeRegions(text))) ? match : "",
  );
}

function normalizeReasoningProgressInput(text: string): string {
  const normalized = normalizeReasoningProgressLine(text);
  const italic = normalized.match(/^_(.*)_$/u);
  return (italic?.[1] ?? normalized).trim();
}

export function formatReasoningProgressDisplayLine(text: string, maxChars: number): string {
  const normalizedText = normalizeReasoningProgressInput(text);
  const formatted = normalizeReasoningProgressLine(formatReasoningMessage(normalizedText));
  if (!formatted) {
    return "";
  }
  if (
    Array.from(sliceUtf16Safe(formatted, 0, (Math.max(0, maxChars) + 1) * 2)).length <= maxChars
  ) {
    return formatted;
  }
  const italic = formatted.match(/^_(.*)_$/u);
  if (!italic) {
    return compactProgressText(formatted, maxChars);
  }
  const body = compactProgressText((italic[1] ?? "").trim(), Math.max(1, maxChars - 2));
  return body ? `_${body}_` : "";
}

export function sanitizeProgressStatusText(text: string): string {
  return stripInlineDirectiveTagsForDelivery(text).text.trim();
}

export function normalizeCommentaryProgressText(text: string): string {
  const cleaned = sanitizeProgressStatusText(text);
  if (!cleaned) {
    return "";
  }
  return cleaned
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((line) => `_${line}_`)
    .join("\n");
}

function mergeReasoningProgressText(
  current: string,
  incoming: string,
  options?: { snapshot?: boolean },
): string {
  if (!current) {
    return incoming;
  }
  const normalizedCurrent = normalizeReasoningProgressInput(current);
  const normalizedIncoming = normalizeReasoningProgressInput(incoming);
  if (!normalizedIncoming) {
    return shouldAppendEmptyReasoningProgressDelta(current, incoming)
      ? `${current}${incoming}`
      : current;
  }
  if (normalizedIncoming === normalizedCurrent) {
    return current;
  }
  if (
    options?.snapshot === true ||
    REASONING_PROGRESS_HEADING_RE.test(incoming) ||
    (normalizedCurrent && normalizedIncoming.startsWith(normalizedCurrent))
  ) {
    return incoming;
  }
  return `${current}${incoming}`;
}

function shouldAppendEmptyReasoningProgressDelta(current: string, incoming: string): boolean {
  return (
    isPartialReasoningProgressTagPrefix(current) ||
    isPartialReasoningProgressTagPrefix(incoming) ||
    hasReasoningProgressTagOutsideCode(incoming)
  );
}

function hasReasoningProgressTagOutsideCode(text: string): boolean {
  let codeRegions: CodeRegion[] | undefined;
  for (const match of text.matchAll(REASONING_PROGRESS_TAG_RE)) {
    if (!isInsideCode(match.index, (codeRegions ??= findCodeRegions(text)))) {
      return true;
    }
  }
  return false;
}
export function resolveCommentaryLineId(commentary: {
  itemId?: string;
  normalized: string;
  bareNormalized: string;
  lastIdLessCommentaryId?: string;
  lastIdLessCommentaryBare: string;
}): string {
  if (commentary.itemId) {
    return `commentary:${commentary.itemId}`;
  }
  if (!commentary.normalized) {
    return "";
  }
  const continuesOpenLine =
    Boolean(commentary.lastIdLessCommentaryBare) &&
    (commentary.bareNormalized.startsWith(commentary.lastIdLessCommentaryBare) ||
      commentary.lastIdLessCommentaryBare.startsWith(commentary.bareNormalized));
  if (continuesOpenLine && commentary.lastIdLessCommentaryId) {
    return commentary.lastIdLessCommentaryId;
  }
  return `commentary:${commentary.normalized}`;
}

export function createReasoningProgressAccumulator() {
  let rawText = "";
  let normalized = "";
  let canAppend = false;
  return {
    reset() {
      rawText = "";
      normalized = "";
      canAppend = false;
    },
    format(text: string, maxChars: number): string {
      // The compositor may have removed a previous snapshot before display.
      if (canAppend && text === normalized) {
        return `_${compactProgressText(text, Math.max(1, maxChars - 2))}_`;
      }
      return formatReasoningProgressDisplayLine(text, maxChars);
    },
    merge(this: void, text?: string, options?: { snapshot?: boolean }): string {
      if (!text) {
        return "";
      }
      if (canAppend) {
        const cumulative = text.startsWith(rawText);
        const suffix = cumulative ? text.slice(rawText.length) : text;
        const shortDelta =
          !options?.snapshot &&
          text.length < normalized.length &&
          !text.trimStart().startsWith("_") &&
          !REASONING_PROGRESS_HEADING_RE.test(text);
        if ((cumulative || shortDelta) && !suffix.includes("<")) {
          // A whitespace-only update compares equal after normalization. Keep
          // the original separator until a later update contributes content.
          const trimmed = collapseReasoningWhitespace(suffix);
          if (trimmed) {
            const separator = /\s$/u.test(rawText) || /^\s/u.test(suffix) ? " " : "";
            normalized += separator + trimmed;
            rawText = cumulative ? text : rawText + text;
          }
          return normalized;
        }
      }
      rawText = mergeReasoningProgressText(rawText, text, options);
      normalized = normalizeReasoningProgressLine(rawText);
      // A short prefix may still become a heading. Tags can reinterpret
      // earlier text, and a trailing underscore can complete an italic span.
      canAppend =
        normalized.length > "> Thinking...".length &&
        !normalized.startsWith("_") &&
        !rawText.includes("<");
      return normalized;
    },
  };
}
