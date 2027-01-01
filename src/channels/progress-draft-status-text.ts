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
  const normalized = normalizeReasoningProgressInput(text);
  if (normalized.includes("<")) {
    const formatted = normalizeReasoningProgressLine(formatReasoningMessage(normalized));
    const italic = formatted.match(/^_(.*)_$/u);
    if (!italic) {
      return compactProgressText(formatted, maxChars);
    }
    return formatPreparedReasoningLine((italic[1] ?? "").trim(), maxChars);
  }
  return formatPreparedReasoningLine(normalized, maxChars);
}

function formatPreparedReasoningLine(text: string, maxChars: number): string {
  const body = compactProgressText(text, Math.max(1, maxChars - 2));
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

function reusableReasoningEnd(raw: string, normalized: string): string | undefined {
  if (normalized.length <= "> Thinking...".length) {
    return undefined;
  }
  if (raw.includes("<")) {
    const name = THINKING_TAG_NAMES.find((tag) => raw.startsWith(`<${tag}>`));
    if (!name || normalized.startsWith("_")) {
      return undefined;
    }
    const next = raw.indexOf("<", 1);
    if (next === -1) {
      return "";
    }
    const end = `</${name}>`;
    return next === raw.length - end.length && raw.endsWith(end) && !/[`~\r\n\t]/u.test(raw)
      ? end
      : undefined;
  }
  if (normalized.startsWith("_") && normalized.endsWith("_")) {
    return raw.endsWith("_") && !/\s_$/u.test(raw) ? "_" : undefined;
  }
  return "";
}

export function createReasoningProgressAccumulator() {
  let rawText = "";
  let normalized = "";
  let end: string | undefined;
  return {
    reset() {
      rawText = "";
      normalized = "";
      end = undefined;
    },
    format(text: string, maxChars: number): string {
      if (end !== undefined && text === normalized) {
        const body = end === "_" ? text.slice(1, -1).trim() : text;
        return formatPreparedReasoningLine(body, maxChars);
      }
      return formatReasoningProgressDisplayLine(text, maxChars);
    },
    merge(this: void, text?: string, options?: { snapshot?: boolean }): string {
      if (!text) {
        return "";
      }
      if (end !== undefined) {
        const prefix = end ? rawText.slice(0, -end.length) : rawText;
        const cumulative =
          text.length >= rawText.length && text.endsWith(end) && text.startsWith(prefix);
        const suffix = cumulative ? text.slice(prefix.length, text.length - end.length) : text;
        const shortDelta =
          !end &&
          !options?.snapshot &&
          text.length < normalized.length &&
          !text.trimStart().startsWith("_") &&
          !REASONING_PROGRESS_HEADING_RE.test(text);
        if (
          (cumulative || shortDelta) &&
          !suffix.includes("<") &&
          !(end && end !== "_" && /[`~\r\n\t]/u.test(suffix)) &&
          !(end === "_" && /\s$/u.test(suffix)) &&
          !(!end && normalized.startsWith("_") && suffix.trimEnd().endsWith("_"))
        ) {
          const trimmed = collapseReasoningWhitespace(suffix);
          if (trimmed) {
            const separator = /\s$/u.test(prefix) || /^\s/u.test(suffix) ? " " : "";
            const next = separator + trimmed;
            normalized = end === "_" ? normalized.slice(0, -1) + next + "_" : normalized + next;
            rawText = cumulative ? text : rawText + text;
          }
          return normalized;
        }
      }
      rawText = mergeReasoningProgressText(rawText, text, options);
      normalized = normalizeReasoningProgressLine(rawText);
      end = reusableReasoningEnd(rawText, normalized);
      return normalized;
    },
  };
}
