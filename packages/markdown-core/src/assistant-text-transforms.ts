import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { consumeLineBreak, skipHorizontalWhitespace } from "../../tool-call-repair/src/grammar.js";
import { stripPlainTextToolCallBlocks } from "../../tool-call-repair/src/payload.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  isInsideMarkdownCodeRegion as isInsideCode,
  stripLinesOutsideCode,
} from "./markdown-code-regions.js";
import { scanReasoningTags } from "./reasoning-tag-syntax.js";
import { stripToolCallXmlTagsInternal } from "./tool-call-xml-transform.js";
import { createQuotedStringScanner, parseXmlTagAt } from "./xml-tag-at.js";

const MEMORY_TAG_RE = /<\s*(\/?)\s*relevant[-_]memories\b[^<>]*>/gi;
const MEMORY_TAG_QUICK_RE = /<\s*\/?\s*relevant[-_]memories\b/i;
const LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE = /\[\s*\/?\s*TOOL_(?:CALL|RESULT)\s*\]/i;
const LEGACY_BRACKET_OPEN_HEADERS = ["[TOOL_CALL]", "[TOOL_RESULT]"];
const traceIconHeads = ["📊", "🛠️", "📖", "📝", "🔍", "🔎", "⚙️"].flatMap((icon) => [
  [icon],
  ["⚠️", icon],
]);
const traceChannelHeads = ["tool call", "tool result", "function call"].flatMap((name) =>
  ["", "-", "_", " "].flatMap((separator) =>
    [":", "="].map((delimiter) => [name.replace(" ", separator), delimiter]),
  ),
);
const traceLineRules = [
  {
    heads: traceIconHeads,
    body: /\s*(?:Session Status|Exec|Read|Edit|Write|Patch|Search|Open|Click|Find|Screenshot|Update Plan|Tool Call|Tool Result|Function Call|Shell|Command)\s*:/,
  },
  {
    heads: [["⚠️", "🛠️"]],
    body: /\s+(?:(?:Exec|Bash)\s+failed(?:(?:\s+\(exit\s+-?\d+\))|(?:\s*:[^\r\n]*))?|\S[^\r\n]*\s+\(agent\)`{0,2}\s+failed(?:\s*:[^\r\n]*)?)\s*$/,
  },
  {
    heads: [["🛠️"]],
    body: /\s*(?:(?:(?:elevated|pty)\b\s*(?:·|,)\s*)+)?(?:`{1,2}\s*\S|(?:run|check|fetch|pull|push|view|show|list|switch|create|merge|rebase|stage|restore|reset|stash|search|find|print|copy|move|remove|install|start|cd|git|pnpm|npm|yarn|bun|node|python|python3|bash|sh)\b)/,
  },
  { heads: traceChannelHeads, body: /(?:)/ },
];
export const INTERNAL_TRACE_LINE_RE = new RegExp(
  `^(?:>\\s*)?(?:${traceLineRules
    .map(
      ({ heads, body }) =>
        `(?:${heads.map((parts) => parts.join("\\s*")).join("|")})${body.source}`,
    )
    .join("|")})`,
  "i",
);
export const traceLineHeads = traceLineRules.flatMap(({ heads }) =>
  heads.flatMap((parts) => [parts, [">", ...parts]]),
);
const INTERNAL_TRACE_HEAD_RE = new RegExp(
  `^[^\\S\\r\\n]*(?:${traceLineHeads.map((parts) => parts.join("\\s*")).join("|")})`,
  "im",
);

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

export function scanLegacyBracketToolCallBlocks(
  text: string,
  codeRegions: ReturnType<typeof findCodeRegions>,
  preserveUnclosed = false,
  onClosedPayload?: (start: number, end: number) => void,
): LegacyBracketBlockScan {
  let result = "";
  let cursor = 0;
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
    if (
      openStart < cursor ||
      isInsideCode(openStart, codeRegions) ||
      INTERNAL_TRACE_LINE_RE.test(
        text.slice(text.lastIndexOf("\n", openStart) + 1, openStart).trim(),
      )
    ) {
      continue;
    }
    const payloadStart = openStart + openMatch[0].length;
    const isResult = openMatch[1]?.toUpperCase() === "RESULT";
    const quoted = /^\s*(?:(?:tool|result|output|content)\s*(?:=>|:)\s*)?[{["']/i.test(
      text.slice(payloadStart),
    )
      ? createQuotedStringScanner(text, payloadStart)
      : undefined;
    const closeRe = isResult ? /\[\s*\/\s*TOOL_RESULT\s*\]/gi : /\[\s*\/\s*TOOL_CALL\s*\]/gi;
    closeRe.lastIndex = payloadStart;
    let closeMatch = closeRe.exec(text);
    while (
      closeMatch &&
      (quoted ? quoted(closeMatch.index) : isInsideCode(closeMatch.index, codeRegions))
    ) {
      closeMatch = closeRe.exec(text);
    }
    const payload = text.slice(payloadStart, closeMatch?.index);
    const isToolPayload = isResult
      ? /^\s*[{[]/.test(payload) ||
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
      index = payloadEnd ?? args;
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

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index;
    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    const isClose = match[1] === "/";
    if (
      !isClose &&
      INTERNAL_TRACE_LINE_RE.test(text.slice(text.lastIndexOf("\n", idx) + 1, idx).trim())
    ) {
      continue;
    }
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

  if (memoryStart === undefined || preserveUnclosed) {
    result += text.slice(memoryStart ?? lastIndex);
  }

  return result;
}

const isTrace = (line: string) => INTERNAL_TRACE_LINE_RE.test(line.trim());

export function stripAssistantInternalTraceLines(text: string): string {
  return INTERNAL_TRACE_HEAD_RE.test(text) ? stripLinesOutsideCode(text, isTrace) : text;
}

export function stripTraceLinesBeforeDelivery(text: string): string {
  if (!INTERNAL_TRACE_HEAD_RE.test(text)) {
    return text;
  }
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
