import {
  consumeJsonish,
  type DowngradedToolCallScan,
  scanDowngradedToolCalls,
  scanLegacyBracketToolCallBlocks,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
} from "./assistant-text-transforms.js";
import { isInAssistantTraceLine } from "./assistant-trace-lines.js";
import { isInsideMarkdownCodeRegion as isInsideCode } from "./markdown-code-regions.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  scanReasoningTags,
} from "./reasoning-tag-parser.js";
import { stripToolCallXmlTagsInternal } from "./tool-call-xml-transform.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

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

const TOOL_RESULT_HEADER = /\[Tool Result for ID[^\x5b\x5d\r\n]*(?:\]|(?=\r?\n\[|$))/gi;
const NEXT_TOOL_HEADER = /\r?\n(?=\[Tool (?:Call:|Result for ID)[^\]]*\])/gi;

function structuredResultEnd(input: string, headerEnd: number): number | null {
  const payload = input.slice(headerEnd).trimStart();
  if (!/^[{["]/.test(payload)) {
    return null;
  }
  const end = consumeJsonish(input, headerEnd);
  if (end === null) {
    return null;
  }
  try {
    JSON.parse(input.slice(headerEnd, end));
    return end;
  } catch {
    return null;
  }
}

function resultEnd(
  input: string,
  headerEnd: number,
  end: number,
  structured = structuredResultEnd(input, headerEnd),
): number {
  if (input[headerEnd - 1] !== "]") {
    return headerEnd;
  }
  if (
    structured !== null &&
    (structured >= end || /^[ \t]*(?:[\r\n<]|$)/.test(input.slice(structured, end)))
  ) {
    return structured;
  }
  const after = structured ?? headerEnd;
  const rest = input.slice(after, end);
  let code: ReturnType<typeof findCodeRegions> | undefined;
  for (const next of rest.matchAll(NEXT_TOOL_HEADER)) {
    if (!isInsideCode(next.index + next[0].length, (code ??= findCodeRegions(rest)))) {
      return after + next.index;
    }
  }
  return end;
}

function scanToolResults(text: string, regions?: ReturnType<typeof findCodeRegions>) {
  const lastOpen = text.lastIndexOf("[");
  const incomplete =
    lastOpen > text.lastIndexOf("]") && !isInsideCode(lastOpen, regions ?? findCodeRegions(text));
  if (!/\[Tool Result for ID/i.test(text)) {
    return { text, pending: incomplete };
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
    pending: cursor === text.length || incomplete,
  };
}

export function stripToolCallArguments(text: string): string {
  return scanDowngradedToolCalls(text).text;
}

export function toolResultSpans(raw: string) {
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of raw.matchAll(TOOL_RESULT_HEADER)) {
    if (match.index < (spans.at(-1)?.end ?? 0)) {
      continue;
    }
    const headerEnd = match.index + match[0].length;
    const payloadEnd = structuredResultEnd(raw, headerEnd);
    spans.push({ start: match.index, end: payloadEnd ?? headerEnd });
  }
  return spans;
}

export function stripBlockToolResults(
  blocks: readonly string[],
  separators: readonly string[],
): readonly string[] {
  const raw = blocks.join("");
  if (!/\[Tool Result for ID/i.test(raw)) {
    return blocks;
  }
  const spans = toolResultSpans(raw);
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
    const previousEnd = hidden.at(-1)?.end;
    if (
      isInAssistantTraceLine(source, start) ||
      isInsideCode(start, hidden) ||
      regions.some(
        (region) =>
          start >= region.start && start < region.end && !isInsideCode(region.start, hidden),
      )
    ) {
      continue;
    }
    if (
      previousEnd !== undefined &&
      /[`~\t]| {4}/.test(source.slice(previousEnd, start)) &&
      isInsideCode(start - previousEnd, findCodeRegions(source.slice(previousEnd)))
    ) {
      continue;
    }
    const headerEnd = start + match[0].length;
    const structured = structuredResultEnd(source, headerEnd);
    const through = structured ?? headerEnd;
    while (index + 1 < ends.length && (ends[index] ?? 0) < through) {
      index++;
    }
    hidden.push({ start, end: resultEnd(source, headerEnd, ends[index] ?? through, structured) });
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
