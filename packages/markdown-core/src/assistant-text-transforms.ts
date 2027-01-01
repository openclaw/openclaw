import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { consumeLineBreak, skipHorizontalWhitespace } from "../../tool-call-repair/src/grammar.js";
import { stripPlainTextToolCallBlocks } from "../../tool-call-repair/src/payload.js";
import {
  INTERNAL_TRACE_LINE_RE,
  INTERNAL_TRACE_HEAD_RE,
  isInAssistantTraceLine,
} from "./assistant-trace-lines.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  isInsideMarkdownCodeRegion as isInsideCode,
  projectLinesOutsideCode,
  stripLinesOutsideCode,
} from "./markdown-code-regions.js";
import { scanReasoningTags } from "./reasoning-tag-syntax.js";
import { stripToolCallXmlTagsInternal } from "./tool-call-xml-transform.js";
import { createQuotedStringScanner, parseXmlTagAt } from "./xml-tag-at.js";

const MEMORY_TAG_RE = /<\s*(\/?)\s*relevant[-_]memories\b[^<>]*>/gi;
const MEMORY_TAG_QUICK_RE = /<\s*\/?\s*relevant[-_]memories\b/i;
const LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE = /\[\s*\/?\s*TOOL_(?:CALL|RESULT)\s*\]/i;
const LEGACY_BRACKET_OPEN_HEADERS = ["[TOOL_CALL]", "[TOOL_RESULT]"];

export { INTERNAL_TRACE_LINE_RE, createTraceLineHeads } from "./assistant-trace-lines.js";

export function stripMinimaxToolCallXml(
  text: string,
  options?: { recoverUnclosed?: boolean; onClosedPayload?: (start: number, end: number) => void },
): string {
  const encodedTransportBoundaryRe = /\]?<\]minimax\[>\[/g;
  const encodedToolCallOpenRe = /\]?<\]minimax\[>\[<tool_call>/g;
  const encodedToolCallCloseRe = /\]?<\]minimax\[>\[<\/tool_call>/g;
  if (!text || (!/minimax:tool_call/i.test(text) && !encodedToolCallOpenRe.test(text))) {
    return text;
  }
  encodedToolCallOpenRe.lastIndex = 0;

  const sourceCodeRegions = findCodeRegions(text);
  let normalized = "";
  let envelopeCursor = 0;
  for (const openMatch of text.matchAll(encodedToolCallOpenRe)) {
    const start = openMatch.index;
    if (start < envelopeCursor || isInsideCode(start, sourceCodeRegions)) {
      continue;
    }

    encodedToolCallCloseRe.lastIndex = start + openMatch[0].length;
    let closeMatch = encodedToolCallCloseRe.exec(text);
    while (closeMatch && isInsideCode(closeMatch.index, sourceCodeRegions)) {
      closeMatch = encodedToolCallCloseRe.exec(text);
    }
    if (!closeMatch) {
      break;
    }

    const end = closeMatch.index + closeMatch[0].length;
    options?.onClosedPayload?.(start, end);
    normalized += text.slice(envelopeCursor, start);
    if (sourceCodeRegions.some((region) => region.start >= start && region.end <= end)) {
      envelopeCursor = end;
      continue;
    }
    normalized += text.slice(start, end).replace(encodedTransportBoundaryRe, "");
    envelopeCursor = end;
  }
  normalized += text.slice(envelopeCursor);

  if (!/minimax:tool_call/i.test(normalized)) {
    return normalized;
  }

  const codeRegions = findCodeRegions(normalized);
  const minimaxToolXmlRe = /(<invoke\b[^>]*>)|<\/?minimax:tool_call>/gi;
  let result = "";
  let cursor = 0;
  for (const match of normalized.matchAll(minimaxToolXmlRe)) {
    const start = match.index;
    if (start < cursor || isInsideCode(start, codeRegions)) {
      continue;
    }
    let end = start + match[0].length;
    if (match[1]) {
      const tag = parseXmlTagAt(normalized, start);
      if (!tag || tag.isTruncated) {
        continue;
      }
      const isInsideQuote = /^\s*[{[]/.test(normalized.slice(tag.end))
        ? createQuotedStringScanner(normalized, tag.end)
        : undefined;
      const closeRe = /<\/invoke>/gi;
      closeRe.lastIndex = tag.end;
      let close = closeRe.exec(normalized);
      const recoveryClose = close;
      while (
        close &&
        (isInsideQuote ? isInsideQuote(close.index) : isInsideCode(close.index, codeRegions))
      ) {
        close = closeRe.exec(normalized);
      }
      if (!close && isInsideQuote && options?.recoverUnclosed !== false) {
        close = recoveryClose;
      }
      if (!close) {
        continue;
      }
      end = close.index + close[0].length;
      if (normalized === text) {
        options?.onClosedPayload?.(start, end);
      }
    }
    result += normalized.slice(cursor, start);
    cursor = end;
  }
  result += normalized.slice(cursor);
  return result;
}

export type LegacyBracketBlockScan = {
  text: string;
  pending: boolean;
};

export function protectClosedReasoning(
  source: string,
  regions: ReturnType<typeof findCodeRegions>,
) {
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
      regions.push({ start: reasoningStart, end: tag.index + tag.text.length, block: false });
    }
  }
}

export function scanLegacyBracketToolCallBlocks(
  text: string,
  codeRegions: ReturnType<typeof findCodeRegions>,
  preserveUnclosed = false,
  onClosedPayload?: (start: number, end: number) => void,
): LegacyBracketBlockScan {
  let result = "";
  let cursor = 0;
  let protectedOpeners = codeRegions;
  if (text.includes("<") && LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE.test(text)) {
    protectedOpeners = codeRegions.slice();
    stripToolCallXmlTagsInternal(
      text,
      { stripFunctionCallsXmlPayloads: true },
      false,
      () => codeRegions,
      undefined,
      (start, end) => protectedOpeners.push({ start, end, block: false }),
    );
    protectClosedReasoning(text, protectedOpeners);
  }
  const pendingStart = text.lastIndexOf("[");
  const pendingTail =
    pendingStart > text.lastIndexOf("]")
      ? text.slice(pendingStart).replace(/\s+/gu, "").toUpperCase()
      : "";
  let pending =
    pendingTail.length > 0 &&
    LEGACY_BRACKET_OPEN_HEADERS.some((header) => header.startsWith(pendingTail)) &&
    !isInsideCode(pendingStart, codeRegions);
  for (const openMatch of text.matchAll(/\[\s*TOOL_(CALL|RESULT)\s*\]/gi)) {
    const openStart = openMatch.index;
    if (openStart < cursor || isInsideCode(openStart, protectedOpeners)) {
      continue;
    }
    const payloadStart = openStart + openMatch[0].length;
    const isResult = openMatch[1]?.toUpperCase() === "RESULT";
    const label = /^\s*(?:(?:tool|result|output|content)\s*(?:=>|:)\s*)?/i.exec(
      text.slice(payloadStart),
    );
    const valueStart = payloadStart + (label?.[0].length ?? 0);
    const quoted = /[{["']/.test(text.charAt(valueStart))
      ? createQuotedStringScanner(text, valueStart)
      : undefined;
    const closeRe = isResult ? /\[\s*\/\s*TOOL_RESULT\s*\]/gi : /\[\s*\/\s*TOOL_CALL\s*\]/gi;
    closeRe.lastIndex = payloadStart;
    let closeMatch = closeRe.exec(text);
    while (closeMatch) {
      if (!quoted?.(closeMatch.index)) {
        if (!isInsideCode(closeMatch.index, codeRegions)) {
          break;
        }
        const value = text.slice(valueStart, closeMatch.index).trimEnd();
        if (/^[{["]/.test(value) && consumeJsonish(value, 0) === value.length) {
          break;
        }
      }
      closeMatch = closeRe.exec(text);
    }
    const payload = text.slice(payloadStart, closeMatch?.index);
    if (
      isInAssistantTraceLine(text, openStart) &&
      (!closeMatch || LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE.test(payload))
    ) {
      continue;
    }
    const isToolPayload = isResult
      ? /^\s*[{[]/.test(payload) ||
        (payload.trimStart().startsWith('"') &&
          consumeJsonish(payload, 0) === payload.trimEnd().length) ||
        /\b(?:tool|result|output|content)\s*=>/i.test(payload) ||
        /\b(?:tool|result|output|content)\s*:/i.test(payload)
      : /\btool\s*=>\s*["'][A-Za-z_][A-Za-z0-9_.:-]{0,119}["']/i.test(payload) &&
        /\bargs\s*=>/i.test(payload);
    pending ||= !closeMatch;
    if (!isToolPayload || (preserveUnclosed && !closeMatch)) {
      continue;
    }
    result += text.slice(cursor, openStart);
    cursor = closeMatch ? closeMatch.index + closeMatch[0].length : text.length;
    if (closeMatch) {
      onClosedPayload?.(openStart, cursor);
    }
    if (cursor === text.length) {
      break;
    }
  }
  return { text: result + text.slice(cursor), pending };
}

export function stripLegacyBracketToolCallBlocks(text: string, preserveUnclosed = false): string {
  if (!text || !LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE.test(text)) {
    return text;
  }
  return scanLegacyBracketToolCallBlocks(text, findCodeRegions(text), preserveUnclosed).text;
}

export function consumeJsonish(input: string, start: number): number | null {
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

export type DowngradedToolCallScan = {
  text: string;
  pending: boolean;
};

export function toolArgumentsStart(input: string, headerEnd: number): number | undefined {
  let index = skipHorizontalWhitespace(input, headerEnd);
  index = skipHorizontalWhitespace(input, consumeLineBreak(input, index) ?? index);
  if (normalizeLowercaseStringOrEmpty(input.slice(index, index + 9)) !== "arguments") {
    return undefined;
  }
  index += 9;
  if (input[index] === ":") {
    index++;
  }
  return skipHorizontalWhitespace(input, index);
}

export function scanDowngradedToolCalls(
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
    const headerEnd = start + match[0].length;
    const args = toolArgumentsStart(input, headerEnd);
    let index = skipHorizontalWhitespace(input, headerEnd);
    if (args !== undefined) {
      const payloadEnd = consumeJsonish(input, args);
      if (payloadEnd === null) {
        pending = true;
      } else {
        onClosedPayload?.(start, payloadEnd);
      }
      index = payloadEnd ?? input.length;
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

export function stripRelevantMemoriesTags(
  text: string,
  preserveUnclosed = false,
  onClosedPayload?: (start: number, end: number) => void,
): string {
  if (!text || !MEMORY_TAG_QUICK_RE.test(text)) {
    return text;
  }
  MEMORY_TAG_RE.lastIndex = 0;

  const codeRegions = findCodeRegions(text);
  const protect = (start: number, end: number) => codeRegions.push({ start, end, block: false });
  stripToolCallXmlTagsInternal(
    text,
    { stripFunctionCallsXmlPayloads: true },
    false,
    () => codeRegions,
    undefined,
    protect,
  );
  scanLegacyBracketToolCallBlocks(text, codeRegions, true, protect);
  scanDowngradedToolCalls(text, codeRegions, protect);
  let result = "";
  let lastIndex = 0;
  let memoryStart: number | undefined;
  let traceStart: number | undefined;

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index;
    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    const isClose = match[1] === "/";
    if (memoryStart === undefined && !isClose && isInAssistantTraceLine(text, idx)) {
      traceStart = idx;
      continue;
    }
    if (traceStart !== undefined && isClose) {
      memoryStart = traceStart;
      result += text.slice(lastIndex, traceStart);
    }
    traceStart = undefined;
    if (memoryStart === undefined) {
      result += text.slice(lastIndex, idx);
      if (!isClose) {
        memoryStart = idx;
      }
    } else if (isClose) {
      onClosedPayload?.(memoryStart, idx + match[0].length);
      memoryStart = undefined;
    }

    lastIndex = idx + match[0].length;
  }

  if (traceStart !== undefined) {
    result += text.slice(lastIndex, traceStart);
  } else if (memoryStart === undefined || preserveUnclosed) {
    result += text.slice(memoryStart ?? lastIndex);
  }

  return result;
}

const isTrace = (line: string) => INTERNAL_TRACE_LINE_RE.test(line.trim());

export function structuredResultEnd(input: string, headerEnd: number): number | null {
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

function unfinishedTraceEnd(text: string, start: number): number {
  let end = text.indexOf("\n", start);
  const containers: string[] = [];
  for (let i = start; i < end; i++) {
    const token = text.charAt(i);
    if (token === '"') {
      i = (consumeJsonish(text, i) ?? end) - 1;
    } else if (token === "[" || token === "{") {
      containers.push(token);
    } else if (token === "]" || token === "}") {
      containers.pop();
    }
  }
  while (end !== -1) {
    const next = end + 1;
    const lineEnd = text.indexOf("\n", next);
    const line = text.slice(next, lineEnd === -1 ? text.length : lineEnd).trim();
    if (
      line &&
      containers.at(-1) === "[" &&
      line !== "[" &&
      line !== "{" &&
      !/^[}\]],?$/.test(line)
    ) {
      try {
        JSON.parse(line.replace(/,\s*$/, ""));
      } catch {
        if (lineEnd === -1 && /^["[{]/.test(line) && consumeJsonish(line, 0) === null) {
          return text.length;
        }
        return end;
      }
    } else if (line.startsWith('"')) {
      const keyEnd = consumeJsonish(line, 0);
      if (keyEnd === null) {
        return lineEnd === -1 ? text.length : end;
      }
      if (!/^\s*:/.test(line.slice(keyEnd))) {
        return end;
      }
      const value = line
        .slice(keyEnd)
        .replace(/^\s*:\s*/, "")
        .replace(/,\s*$/, "");
      if (value === "{" || value === "[") {
        containers.push(value);
      } else if (value) {
        if (lineEnd === -1 && value.startsWith('"') && consumeJsonish(value, 0) === null) {
          return text.length;
        }
        try {
          JSON.parse(value);
        } catch {
          return end;
        }
      }
    } else if (line === "[" || line === "{") {
      containers.push(line);
    } else if (/^[}\]],?$/.test(line)) {
      containers.pop();
    } else if (line && !/^(?:[{}[\],]+|(?:true|false|null|-?\d+(?:\.\d+)?)\s*,)$/.test(line)) {
      return end;
    }
    end = lineEnd;
  }
  return text.length;
}

function stripStructuredTracePayloads(
  text: string,
  skipped?: (line: number, start: number, end: number, pending: boolean) => void,
  itemBoundary = false,
): string {
  if (!itemBoundary && !text.includes("{") && !text.includes("[")) {
    return text;
  }
  let regions: ReturnType<typeof findCodeRegions> | undefined;
  let cursor = 0;
  let result = "";
  for (const match of text.matchAll(/^[^\n]+/gm)) {
    if (match.index < cursor) {
      continue;
    }
    const line = match[0].trimStart();
    const head = INTERNAL_TRACE_LINE_RE.exec(line);
    if (!head) {
      continue;
    }
    const from = match.index + match[0].length - line.length + head[0].length;
    const prefix =
      /^(?:[ \t]*[\w.-]+)?(?:\s*(?:args|arguments|parameters|input)\s*[:=]\s*|[ \t]*(?:\r?\n[ \t]*)?)(?=$|\{|\[\s*(?:[[{"\d-]|true\b|false\b|null\b))/i.exec(
        text.slice(from),
      );
    if (!prefix) {
      continue;
    }
    const start = from + prefix[0].length;
    if (
      (!itemBoundary && start === text.length) ||
      isInsideCode(match.index, (regions ??= findCodeRegions(text)))
    ) {
      continue;
    }
    const complete = structuredResultEnd(text, start);
    const end = complete ?? unfinishedTraceEnd(text, start);
    skipped?.(
      match.index,
      from,
      end,
      complete === null && /^\r?\n[ \t]*"[^\r\n]*$/.test(text.slice(end)),
    );
    result += text.slice(cursor, from);
    cursor = end;
  }
  return cursor ? result + text.slice(cursor) : text;
}

export function projectAssistantTraceLines(text: string, boundary: number) {
  let retainStart = boundary && text.slice(boundary).trim() ? boundary : 0;
  let removed = 0;
  const source = stripStructuredTracePayloads(text, (line, from, end, pending) => {
    if (pending) {
      retainStart = 0;
    }
    if (line < retainStart) {
      if (end > retainStart) {
        retainStart = 0;
      } else {
        removed += end - from;
      }
    }
  });
  const projected = projectLinesOutsideCode(source, isTrace, Math.max(0, retainStart - removed));
  return { ...projected, retainStart };
}

export function stripAssistantInternalTraceLines(text: string): string {
  return INTERNAL_TRACE_HEAD_RE.test(text)
    ? stripLinesOutsideCode(stripStructuredTracePayloads(text), isTrace)
    : text;
}

export function stripTraceLinesBeforeDelivery(input: string, itemBoundary = false): string {
  if (!INTERNAL_TRACE_HEAD_RE.test(input)) {
    return input;
  }
  const text = stripStructuredTracePayloads(input, undefined, itemBoundary);
  if (!/<\s*\//.test(text)) {
    return stripLinesOutsideCode(text, isTrace);
  }
  let cursor = 0;
  let depth = 0;
  return stripLinesOutsideCode(text, isTrace, (line, offset, regions) => {
    for (const tag of scanReasoningTags(text.slice(cursor, offset)).tags) {
      if (!tag.isSelfClosing && !isInsideCode(cursor + tag.index, regions)) {
        depth = Math.max(0, depth + (tag.isClose ? -1 : 1));
      }
    }
    cursor = offset + line.length;
    const quoted = createQuotedStringScanner(line.replace(/(\p{L})'(?=\p{L})/gu, "$1 "), 0);
    let suffix = "";
    for (const close of line.matchAll(/<\s*\/\s*[^<>]+>/g)) {
      if (quoted(close.index) || isInsideCode(offset + close.index, regions)) {
        continue;
      }
      if (depth > 0 && scanReasoningTags(close[0]).tags[0]?.isClose) {
        depth--;
        suffix += close[0];
      } else if (!depth && /^<\s*\/\s*final\s*>$/i.test(close[0])) {
        suffix += close[0];
      }
    }
    return suffix;
  });
}

export function stripInvisibleAssistantText(text: string): string {
  return /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u.test(text) ? "" : text;
}

export const plainToolCallTransform = (text: string) =>
  stripPlainTextToolCallBlocks(text, { resolveProtectedRanges: findCodeRegions });
