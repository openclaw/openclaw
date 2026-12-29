import { stripPlainTextToolCallBlocks } from "../../../packages/tool-call-repair/src/payload.js";
import { escapeRegExp } from "../regexp.js";
import { findCodeRegions, isInsideCode, stripLinesOutsideCode } from "./code-ranges.js";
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
        `(?:${heads.map((parts) => parts.map(escapeRegExp).join("\\s*")).join("|")})${body.source}`,
    )
    .join("|")})`,
  "i",
);
export const traceLineHeads = traceLineRules.flatMap(({ heads }) =>
  heads.flatMap((parts) => [parts, [">", ...parts]]),
);
const INTERNAL_TRACE_HEAD_RE = new RegExp(
  `^[^\\S\\r\\n]*(?:${traceLineHeads
    .map((parts) => parts.map(escapeRegExp).join("\\s*"))
    .join("|")})`,
  "im",
);

function findMinimaxInvokeClose(
  text: string,
  tagEnd: number,
  codeRegions: ReturnType<typeof findCodeRegions>,
  closeRe: RegExp,
  options?: { recoverUnclosed?: boolean; jsonLookaheadRe?: RegExp },
): RegExpExecArray | null {
  const jsonLookaheadRe = options?.jsonLookaheadRe ?? /\s*[{[]/y;
  jsonLookaheadRe.lastIndex = tagEnd;
  const isInsideQuote = jsonLookaheadRe.test(text)
    ? createQuotedStringScanner(text, tagEnd)
    : undefined;
  closeRe.lastIndex = tagEnd;
  let close = closeRe.exec(text);
  const recoveryClose = close;
  while (
    close &&
    (isInsideQuote
      ? isInsideQuote(close.index)
      : isInsideCode(close.index, codeRegions) ||
        isInsideCode(close.index + close[0].length - "</invoke>".length, codeRegions))
  ) {
    close = closeRe.exec(text);
  }
  if (!close && isInsideQuote && options?.recoverUnclosed !== false) {
    close = recoveryClose;
  }
  return close;
}

export type MinimaxToolCallScan = {
  text: string;
  canSettle: boolean;
  retainedOutputStart: number;
};

export function scanMinimaxToolCallXml(
  text: string,
  options?: {
    recoverUnclosed?: boolean;
    codeRegions?: ReturnType<typeof findCodeRegions>;
    settleBefore?: number;
  },
): MinimaxToolCallScan {
  const encodedTransportBoundaryRe = /\]?<\]minimax\[>\[/g;
  const encodedToolCallOpenRe = /\]?<\]minimax\[>\[<tool_call>/g;
  const encodedToolCallCloseRe = /\]?<\]minimax\[>\[<\/tool_call>/g;
  const encodedInvokeOpenRe = /(\]?<\]minimax\[>\[)(<invoke(?=[\s>]))/gi;
  const encodedInvokeCloseRe = /(?:\]?<\]minimax\[>\[)?<\/invoke>/gi;
  const settleBefore = options?.settleBefore;
  const defaultRetained = settleBefore ?? 0;
  const hasEncodedToolCall = encodedToolCallOpenRe.test(text);
  const hasEncodedInvoke = encodedInvokeOpenRe.test(text);
  if (!text || (!/minimax:tool_call/i.test(text) && !hasEncodedToolCall && !hasEncodedInvoke)) {
    return { text, canSettle: true, retainedOutputStart: defaultRetained };
  }
  encodedToolCallOpenRe.lastIndex = 0;
  encodedInvokeOpenRe.lastIndex = 0;

  let canSettle = true;
  let normalized = text;
  let normalizedSettleBefore = settleBefore;
  let unclosedToolCallStart = Number.POSITIVE_INFINITY;
  let sourceCodeRegions = options?.codeRegions;
  if (hasEncodedToolCall) {
    sourceCodeRegions ??= findCodeRegions(text);
    normalized = "";
    let envelopeCursor = 0;
    let mappedSettleBefore: number | undefined;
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
        unclosedToolCallStart = normalized.length + (start - envelopeCursor);
        if (settleBefore !== undefined && start < settleBefore) {
          canSettle = false;
        }
        break;
      }

      const end = closeMatch.index + closeMatch[0].length;
      if (settleBefore !== undefined && mappedSettleBefore === undefined && settleBefore <= start) {
        mappedSettleBefore = normalized.length + (settleBefore - envelopeCursor);
      } else if (settleBefore !== undefined && start < settleBefore && end > settleBefore) {
        canSettle = false;
      }
      normalized += text.slice(envelopeCursor, start);
      if (sourceCodeRegions.some((region) => region.start >= start && region.end <= end)) {
        envelopeCursor = end;
        continue;
      }
      normalized += text.slice(start, end).replace(encodedTransportBoundaryRe, "");
      envelopeCursor = end;
    }
    if (settleBefore !== undefined && mappedSettleBefore === undefined && canSettle) {
      mappedSettleBefore = normalized.length + (settleBefore - envelopeCursor);
    }
    normalized += text.slice(envelopeCursor);
    normalizedSettleBefore = mappedSettleBefore;
  }

  let bareCodeRegions = normalized === text ? sourceCodeRegions : undefined;
  let strippedSettleBefore = normalizedSettleBefore;
  if (hasEncodedInvoke && encodedInvokeOpenRe.test(normalized)) {
    encodedInvokeOpenRe.lastIndex = 0;
    bareCodeRegions ??= findCodeRegions(normalized);
    let stripped = "";
    let bareCursor = 0;
    let mappedSettleBefore: number | undefined;
    for (const openMatch of normalized.matchAll(encodedInvokeOpenRe)) {
      const start = openMatch.index;
      if (start >= unclosedToolCallStart) {
        break;
      }
      if (start < bareCursor || isInsideCode(start, bareCodeRegions)) {
        continue;
      }
      const tagStart = start + (openMatch[1]?.length ?? 0);
      const tag = parseXmlTagAt(normalized, tagStart);
      if (!tag) {
        continue;
      }
      if (tag.isTruncated) {
        if (normalizedSettleBefore !== undefined) {
          if (start < normalizedSettleBefore) {
            canSettle = false;
          } else if (mappedSettleBefore === undefined) {
            mappedSettleBefore = stripped.length + (normalizedSettleBefore - bareCursor);
          }
        }
        if (options?.recoverUnclosed === false) {
          stripped += normalized.slice(bareCursor, start);
          bareCursor = normalized.length;
          break;
        }
        continue;
      }
      if (tag.isSelfClosing) {
        if (
          normalizedSettleBefore !== undefined &&
          mappedSettleBefore === undefined &&
          normalizedSettleBefore <= start
        ) {
          mappedSettleBefore = stripped.length + (normalizedSettleBefore - bareCursor);
        } else if (
          normalizedSettleBefore !== undefined &&
          start < normalizedSettleBefore &&
          tag.end > normalizedSettleBefore
        ) {
          canSettle = false;
        }
        stripped += normalized.slice(bareCursor, start);
        bareCursor = tag.end;
        continue;
      }
      const close = findMinimaxInvokeClose(
        normalized,
        tag.end,
        bareCodeRegions,
        encodedInvokeCloseRe,
        {
          recoverUnclosed: options?.recoverUnclosed,
          jsonLookaheadRe: /\s*(?:(?:\]?<\]minimax\[>\[)\s*)*[{[]/iy,
        },
      );
      if (!close) {
        if (normalizedSettleBefore !== undefined) {
          if (start < normalizedSettleBefore) {
            canSettle = false;
          } else if (mappedSettleBefore === undefined) {
            mappedSettleBefore = stripped.length + (normalizedSettleBefore - bareCursor);
          }
        }
        if (options?.recoverUnclosed === false) {
          stripped += normalized.slice(bareCursor, start);
          bareCursor = normalized.length;
        }
        break;
      }
      const end = close.index + close[0].length;
      if (
        normalizedSettleBefore !== undefined &&
        mappedSettleBefore === undefined &&
        normalizedSettleBefore <= start
      ) {
        mappedSettleBefore = stripped.length + (normalizedSettleBefore - bareCursor);
      } else if (
        normalizedSettleBefore !== undefined &&
        start < normalizedSettleBefore &&
        end > normalizedSettleBefore
      ) {
        canSettle = false;
      }
      stripped += normalized.slice(bareCursor, start);
      bareCursor = end;
    }
    if (normalizedSettleBefore !== undefined && mappedSettleBefore === undefined && canSettle) {
      mappedSettleBefore = stripped.length + (normalizedSettleBefore - bareCursor);
    }
    stripped += normalized.slice(bareCursor);
    bareCodeRegions = stripped === normalized ? bareCodeRegions : undefined;
    normalized = stripped;
    strippedSettleBefore = mappedSettleBefore;
  }

  if (!/minimax:tool_call/i.test(normalized)) {
    return {
      text: normalized,
      canSettle,
      retainedOutputStart: canSettle ? (strippedSettleBefore ?? 0) : 0,
    };
  }

  const codeRegions = bareCodeRegions ?? findCodeRegions(normalized);
  for (const nsMatch of normalized.matchAll(/minimax:tool_call/gi)) {
    if (!isInsideCode(nsMatch.index, codeRegions)) {
      canSettle = false;
      break;
    }
  }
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
      if (tag.isSelfClosing) {
        end = tag.end;
      } else {
        const close = findMinimaxInvokeClose(normalized, tag.end, codeRegions, /<\/invoke>/gi, {
          recoverUnclosed: options?.recoverUnclosed,
        });
        if (!close) {
          continue;
        }
        end = close.index + close[0].length;
      }
    }
    result += normalized.slice(cursor, start);
    cursor = end;
  }
  result += normalized.slice(cursor);
  return {
    text: result,
    canSettle,
    retainedOutputStart: canSettle ? (strippedSettleBefore ?? 0) : 0,
  };
}

export function stripMinimaxToolCallXml(
  text: string,
  options?: { recoverUnclosed?: boolean },
): string {
  return scanMinimaxToolCallXml(text, options).text;
}

export type LegacyBracketBlockScan = {
  text: string;
  pending: boolean;
};

export function scanLegacyBracketToolCallBlocks(
  text: string,
  codeRegions: ReturnType<typeof findCodeRegions>,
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
    if (openStart < cursor || isInsideCode(openStart, codeRegions)) {
      continue;
    }
    const payloadStart = openStart + openMatch[0].length;
    const isResult = openMatch[1]?.toUpperCase() === "RESULT";
    const closeRe = isResult ? /\[\s*\/\s*TOOL_RESULT\s*\]/gi : /\[\s*\/\s*TOOL_CALL\s*\]/gi;
    closeRe.lastIndex = payloadStart;
    let closeMatch = closeRe.exec(text);
    while (closeMatch && isInsideCode(closeMatch.index, codeRegions)) {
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
    if (!isToolPayload) {
      continue;
    }
    result += text.slice(cursor, openStart);
    cursor = closeMatch ? closeMatch.index + closeMatch[0].length : text.length;
    if (cursor === text.length) {
      break;
    }
  }
  return { text: result + text.slice(cursor), pending };
}

export function stripLegacyBracketToolCallBlocks(text: string): string {
  if (!text || !LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE.test(text)) {
    return text;
  }
  return scanLegacyBracketToolCallBlocks(text, findCodeRegions(text)).text;
}

export function stripRelevantMemoriesTags(text: string): string {
  if (!text || !MEMORY_TAG_QUICK_RE.test(text)) {
    return text;
  }
  MEMORY_TAG_RE.lastIndex = 0;

  const codeRegions = findCodeRegions(text);
  let result = "";
  let lastIndex = 0;
  let inMemoryBlock = false;

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index;
    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    const isClose = match[1] === "/";
    if (!inMemoryBlock) {
      result += text.slice(lastIndex, idx);
      if (!isClose) {
        inMemoryBlock = true;
      }
    } else if (isClose) {
      inMemoryBlock = false;
    }

    lastIndex = idx + match[0].length;
  }

  if (!inMemoryBlock) {
    result += text.slice(lastIndex);
  }

  return result;
}

export function stripAssistantInternalTraceLines(text: string): string {
  if (!INTERNAL_TRACE_HEAD_RE.test(text)) {
    return text;
  }
  return stripLinesOutsideCode(text, (line) => INTERNAL_TRACE_LINE_RE.test(line.trim()));
}

export function stripInvisibleAssistantText(text: string): string {
  return /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u.test(text) ? "" : text;
}

export const plainToolCallTransform = (text: string) =>
  stripPlainTextToolCallBlocks(text, { resolveProtectedRanges: findCodeRegions });
