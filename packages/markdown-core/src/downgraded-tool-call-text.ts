import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { consumeLineBreak, skipHorizontalWhitespace } from "../../tool-call-repair/src/grammar.js";
import {
  INTERNAL_TRACE_LINE_RE,
  scanLegacyBracketToolCallBlocks,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
} from "./assistant-text-transforms.js";
import { isInsideMarkdownCodeRegion as isInsideCode } from "./markdown-code-regions.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  scanReasoningTags,
} from "./reasoning-tag-parser.js";
import { stripToolCallXmlTagsInternal } from "./tool-call-xml-transform.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

function consumeJsonish(input: string, start: number): number | null {
  let index = start;
  while (index < input.length && /[ \t\r\n]/.test(input[index] ?? "")) {
    index += 1;
  }
  const opening = input[index];
  if (opening === undefined) {
    return null;
  }
  if (opening !== "{" && opening !== "[" && opening !== '"') {
    while (index < input.length && input[index] !== "\n" && input[index] !== "\r") {
      index += 1;
    }
    return index;
  }

  let depth = opening === '"' ? 0 : 1;
  let inString = opening === '"';
  let escaped = false;
  for (index += 1; index < input.length; index += 1) {
    const char = input[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
    if (!inString && depth === 0) {
      return index + 1;
    }
  }
  return null;
}

type DowngradedToolCallScan = {
  text: string;
  pending: boolean;
};

function scanDowngradedToolCalls(
  input: string,
  protectedRegions?: ReturnType<typeof findCodeRegions>,
  onClosedPayload?: (start: number, end: number) => void,
): DowngradedToolCallScan {
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined = protectedRegions;
  let result = "";
  let cursor = 0;
  const pendingStart = input.lastIndexOf("[");
  let pending =
    pendingStart > input.lastIndexOf("]") &&
    !isInsideCode(pendingStart, (codeRegions ??= findCodeRegions(input)));
  for (const match of input.matchAll(/\[Tool Call:[^\]]*\]/gi)) {
    const start = match.index;
    if (start < cursor || isInsideCode(start, (codeRegions ??= findCodeRegions(input)))) {
      continue;
    }
    result += input.slice(cursor, start);
    let index = skipHorizontalWhitespace(input, start + match[0].length);
    index = skipHorizontalWhitespace(input, consumeLineBreak(input, index) ?? index);
    if (normalizeLowercaseStringOrEmpty(input.slice(index, index + 9)) === "arguments") {
      index += 9;
      if (input[index] === ":") {
        index += 1;
      }
      if (input[index] === " ") {
        index += 1;
      }
      const payloadEnd = consumeJsonish(input, index);
      if (payloadEnd === null) {
        pending = true;
      } else {
        onClosedPayload?.(start, payloadEnd);
      }
      index = payloadEnd ?? index;
    }
    if (!result || result.endsWith("\n") || result.endsWith("\r")) {
      index = consumeLineBreak(input, index) ?? index;
    }
    cursor = index;
    if (cursor === input.length || !input.includes("\n", cursor)) {
      pending = true;
    }
  }
  return { text: result + input.slice(cursor), pending };
}

export function stripDowngradedToolCallText(
  text: string,
  options?: { preserveTrailingWhitespace?: boolean },
): string {
  if (!text || (!/\[Tool (?:Call|Result)/i.test(text) && !/\[Historical context/i.test(text))) {
    return text;
  }
  let cleaned = text;
  for (const scan of downgradedScanners) {
    cleaned = scan(cleaned).text;
  }
  return trimTextPreservingCode(cleaned, options?.preserveTrailingWhitespace ? "start" : "both");
}

function scanHistoricalContext(
  input: string,
  protectedRegions?: ReturnType<typeof findCodeRegions>,
): DowngradedToolCallScan {
  let codeRegions = protectedRegions;
  const pendingStart = input.lastIndexOf("[");
  let pending =
    pendingStart > input.lastIndexOf("]") &&
    !isInsideCode(pendingStart, (codeRegions ??= findCodeRegions(input)));
  const text = input.replace(/\[Historical context:[^\]]*\]\n?/gi, (match, offset: number) => {
    if (isInsideCode(offset, (codeRegions ??= findCodeRegions(input)))) {
      return match;
    }
    pending ||= offset + match.length === input.length;
    return "";
  });
  return { text, pending };
}

const TOOL_RESULT_HEADER = /\[Tool Result for ID[^\]]*\]/gi;
const NEXT_TOOL_HEADER = /\r?\n(?=\[Tool (?:Call:|Result for ID)[^\]]*\])/i;

function resultEnd(input: string, headerEnd: number, end: number): number {
  const rest = input.slice(headerEnd, end);
  const payload = rest.trimStart();
  const after = /^[{["]/.test(payload) ? consumeJsonish(rest, 0) : 0;
  if (after === null) {
    return end;
  }
  if (after > 0 && /^\s*<\s*final(?:\s|>)/i.test(rest.slice(after))) {
    return headerEnd + after;
  }
  const next = rest.slice(after).search(NEXT_TOOL_HEADER);
  return next < 0 ? end : headerEnd + after + next;
}

function scanToolResults(text: string, regions?: ReturnType<typeof findCodeRegions>) {
  if (!/\[Tool Result for ID/i.test(text)) {
    return { text, pending: text.lastIndexOf("[") > text.lastIndexOf("]") };
  }
  const protectedRegions = regions?.slice() ?? findCodeRegions(text);
  scanDowngradedToolCalls(text, protectedRegions, (start, end) =>
    protectedRegions.push({ start, end, block: false }),
  );
  let cursor = 0;
  let result = "";
  for (const match of text.matchAll(TOOL_RESULT_HEADER)) {
    if (match.index < cursor || isInsideCode(match.index, protectedRegions)) {
      continue;
    }
    result += text.slice(cursor, match.index);
    cursor = resultEnd(text, match.index + match[0].length, text.length);
  }
  return {
    text: result + text.slice(cursor),
    pending: cursor === text.length || text.lastIndexOf("[") > text.lastIndexOf("]"),
  };
}

export function stripToolCallArguments(text: string): string {
  return scanDowngradedToolCalls(text).text;
}

export function stripBlockToolResults(
  blocks: readonly string[],
  separators: readonly string[],
): readonly string[] {
  const raw = blocks.join("");
  if (!/\[Tool Result for ID/i.test(raw)) {
    return blocks;
  }
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of raw.matchAll(TOOL_RESULT_HEADER)) {
    if (match.index < (spans.at(-1)?.end ?? 0)) {
      continue;
    }
    const headerEnd = match.index + match[0].length;
    const payloadEnd = /^\s*[{["]/.test(raw.slice(headerEnd))
      ? consumeJsonish(raw, headerEnd)
      : null;
    spans.push({ start: match.index, end: payloadEnd ?? headerEnd });
  }
  let spanIndex = 0;
  let rawOffset = 0;
  const gaps = blocks.map((block, index) => {
    const boundary = rawOffset;
    rawOffset += block.length;
    while ((spans[spanIndex]?.end ?? Infinity) <= boundary) {
      spanIndex++;
    }
    const span = spans[spanIndex];
    return span && boundary > span.start ? "" : (separators[index] ?? "");
  });
  const source = blocks.map((block, index) => (gaps[index] ?? "") + block).join("");
  const regions = findCodeRegions(source);
  const protect = (start: number, end: number) => regions.push({ start, end, block: false });
  stripMinimaxToolCallXml(source, { recoverUnclosed: false, onClosedPayload: protect });
  stripRelevantMemoriesTags(source, true, protect);
  stripToolCallXmlTagsInternal(
    source,
    { stripFunctionCallsXmlPayloads: true },
    false,
    () => regions,
    undefined,
    protect,
  );
  scanLegacyBracketToolCallBlocks(source, regions, true, protect);
  scanDowngradedToolCalls(source, regions, protect);
  let depth = 0;
  let reasoningStart = 0;
  for (const tag of scanReasoningTags(source).tags) {
    if (tag.isSelfClosing || isInsideCode(tag.index, regions)) {
      continue;
    }
    if (!tag.isClose) {
      if (depth++ === 0) {
        reasoningStart = tag.index;
      }
    } else if (depth > 0 && --depth === 0) {
      protect(reasoningStart, tag.index + tag.text.length);
    }
  }
  let offset = 0;
  const ends = blocks.map((block, index) => {
    offset += (gaps[index]?.length ?? 0) + block.length;
    return offset;
  });
  const hidden: Array<{ start: number; end: number }> = [];
  let index = 0;
  for (const match of source.matchAll(TOOL_RESULT_HEADER)) {
    const start = match.index;
    const lineStart = source.lastIndexOf("\n", start) + 1;
    if (
      INTERNAL_TRACE_LINE_RE.test(source.slice(lineStart, start).trim()) ||
      isInsideCode(start, hidden) ||
      regions.some(
        (region) =>
          start >= region.start && start < region.end && !isInsideCode(region.start, hidden),
      )
    ) {
      continue;
    }
    const headerEnd = start + match[0].length;
    while (index + 1 < ends.length && (ends[index] ?? 0) < headerEnd) {
      index++;
    }
    const payload = source.slice(headerEnd).trimStart();
    const structuredEnd = /^[{["]/.test(payload) ? consumeJsonish(source, headerEnd) : null;
    const end = ends[index] ?? headerEnd;
    hidden.push({
      start,
      end: structuredEnd && structuredEnd > end ? structuredEnd : resultEnd(source, headerEnd, end),
    });
  }
  if (!hidden.length) {
    return blocks;
  }
  let hiddenIndex = 0;
  return blocks.map((block, i) => {
    const end = ends[i] ?? 0;
    const start = end - block.length;
    let cursor = start;
    let result = "";
    while (hiddenIndex < hidden.length) {
      const range = hidden[hiddenIndex];
      if (!range || range.start >= end) {
        break;
      }
      if (range.start > cursor) {
        result += block.slice(cursor - start, range.start - start);
      }
      if (range.end > end) {
        return result;
      }
      cursor = Math.max(cursor, range.end);
      hiddenIndex++;
    }
    return result + block.slice(cursor - start);
  });
}

export const downgradedScanners: Array<
  (text: string, regions?: ReturnType<typeof findCodeRegions>) => DowngradedToolCallScan
> = [scanToolResults, scanDowngradedToolCalls, scanHistoricalContext];
