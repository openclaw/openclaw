import { stripPlainTextToolCallBlocks } from "../../../packages/tool-call-repair/src/payload.js";
import { escapeRegExp } from "../regexp.js";
import { findCodeRegions, isInsideCode, stripLinesOutsideCode } from "./code-ranges.js";
import { createQuotedStringScanner, parseXmlTagAt } from "./xml-tag-at.js";

const MEMORY_TAG_RE = /<\s*(\/?)\s*relevant[-_]memories\b[^<>]*>/gi;
const MEMORY_TAG_QUICK_RE = /<\s*\/?\s*relevant[-_]memories\b/i;
const LEGACY_BRACKET_TOOL_BLOCK_QUICK_RE = /\[\s*\/?\s*TOOL_(?:CALL|RESULT)\s*\]/i;
const LEGACY_BRACKET_OPEN_HEADERS = ["[TOOL_CALL]", "[TOOL_RESULT]"];
const MINIMAX_ENCODED_BOUNDARY = "<]minimax[>[";
const MINIMAX_ENCODED_TOOL_CALL = "<tool_call>";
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

/**
 * Strip malformed Minimax tool invocations that leak into text content.
 * Minimax sometimes embeds tool calls as XML in text blocks instead of
 * proper structured tool calls.
 */
export type MinimaxOpenInvocation = {
  /** Offset of the open `<invoke` tag in the scanned text. */
  start: number;
  /** Exact open tag text, or the partial tag when it is truncated at the end. */
  tag: string;
  /** True when the tag itself is cut off at the end of the text. */
  partial: boolean;
};

export type MinimaxToolCallScan = {
  text: string;
  /** An incomplete transport envelope or invocation still owns the reply suffix. */
  pending: boolean;
  /** One more character can decide whether the incomplete transport prefix is still a candidate. */
  rescanWhileSuppressed?: boolean;
  /** Encoded transport envelope that is still open at the end of this scan. */
  openEncodedEnvelope?: { start: number; openTag: string };
  /** Transport opener split before `<tool_call>` completed at the end of this scan. */
  incompleteEncodedStart?: number;
  /** Invocation tag that is still open (or truncated) at the end of this scan. */
  openInvocation?: MinimaxOpenInvocation;
  /** Minimal opener/quote/escape prefix preserving argument parser state after the open invocation tag. */
  openInvocationJsonPrefix?: string;
};

function openInvocationJsonPrefix(
  source: string,
  invocation: MinimaxOpenInvocation | undefined,
): string | undefined {
  if (!invocation || invocation.partial) {
    return undefined;
  }
  const args = source.slice(invocation.start + invocation.tag.length);
  const opener = /^\s*([{[])/u.exec(args)?.[1];
  if (!opener) {
    return undefined;
  }
  let quoteChar: string | null = null;
  let escaped = false;
  for (const char of args.slice(args.indexOf(opener))) {
    if (quoteChar === null) {
      if (char === '"' || char === "'") {
        quoteChar = char;
      }
    } else if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === quoteChar) {
      quoteChar = null;
    }
  }
  return `${opener}${quoteChar ?? ""}${quoteChar && escaped ? "\\" : ""}`;
}

function findIncompleteEncodedToolCallStart(
  text: string,
  codeRegions: ReturnType<typeof findCodeRegions>,
): number | undefined {
  const boundary = text.lastIndexOf(MINIMAX_ENCODED_BOUNDARY);
  if (boundary < 0) {
    return undefined;
  }
  const tailStart = boundary + MINIMAX_ENCODED_BOUNDARY.length;
  if (text.length - tailStart >= MINIMAX_ENCODED_TOOL_CALL.length) {
    return undefined;
  }
  if (!MINIMAX_ENCODED_TOOL_CALL.startsWith(text.slice(tailStart).toLowerCase())) {
    return undefined;
  }
  const start = boundary > 0 && text[boundary - 1] === "]" ? boundary - 1 : boundary;
  return isInsideCode(start, codeRegions) ? undefined : start;
}

function findIncompleteInvocationStart(
  text: string,
  codeRegions: ReturnType<typeof findCodeRegions>,
): number | undefined {
  let start = text.lastIndexOf("<");
  while (start >= 0) {
    const tag = parseXmlTagAt(text, start);
    if (
      tag?.isTruncated &&
      tag.tagName === "invoke" &&
      !tag.isClose &&
      !isInsideCode(start, codeRegions)
    ) {
      return start;
    }
    if (start === 0) {
      break;
    }
    start = text.lastIndexOf("<", start - 1);
  }
  return undefined;
}

function findOpenInvocationTag(
  text: string,
  fromIndex: number,
  codeRegions: ReturnType<typeof findCodeRegions>,
): MinimaxOpenInvocation | undefined {
  const openRe = /<invoke\b/gi;
  openRe.lastIndex = fromIndex;
  let open: MinimaxOpenInvocation | undefined;
  for (let match = openRe.exec(text); match; match = openRe.exec(text)) {
    const start = match.index;
    if (isInsideCode(start, codeRegions)) {
      continue;
    }
    const tag = parseXmlTagAt(text, start);
    if (!tag || tag.isTruncated) {
      open = { start, tag: text.slice(start), partial: true };
      continue;
    }
    if (tag.isSelfClosing) {
      open = undefined;
      continue;
    }
    const isInsideQuote = /^\s*[{[]/.test(text.slice(tag.end))
      ? createQuotedStringScanner(text, tag.end)
      : undefined;
    const closeRe = /<\/invoke>/gi;
    closeRe.lastIndex = tag.end;
    let close = closeRe.exec(text);
    while (
      close &&
      (isInsideQuote ? isInsideQuote(close.index) : isInsideCode(close.index, codeRegions))
    ) {
      close = closeRe.exec(text);
    }
    open = close ? undefined : { start, tag: text.slice(start, tag.end), partial: false };
  }
  return open;
}

export function scanMinimaxToolCallXml(
  text: string,
  options?: { recoverUnclosed?: boolean },
): MinimaxToolCallScan {
  const recoverUnclosed = options?.recoverUnclosed !== false;
  const encodedTransportBoundaryRe = /\]?<\]minimax\[>\[/g;
  const encodedToolCallOpenRe = /\]?<\]minimax\[>\[<tool_call>/g;
  const encodedToolCallCloseRe = /\]?<\]minimax\[>\[<\/tool_call>/g;
  if (!text) {
    return { text, pending: false };
  }

  const hasMinimaxMarker = /minimax:tool_call/i.test(text);
  if (!hasMinimaxMarker && !text.includes(MINIMAX_ENCODED_BOUNDARY)) {
    return { text, pending: false };
  }

  const sourceCodeRegions = findCodeRegions(text);
  const incompleteEncodedStart = findIncompleteEncodedToolCallStart(text, sourceCodeRegions);
  encodedToolCallOpenRe.lastIndex = 0;
  if (
    !hasMinimaxMarker &&
    !encodedToolCallOpenRe.test(text) &&
    (recoverUnclosed || incompleteEncodedStart === undefined)
  ) {
    return { text, pending: false };
  }
  encodedToolCallOpenRe.lastIndex = 0;

  let normalized = "";
  let envelopeCursor = 0;
  let pending = false;
  let openEncodedEnvelope: { start: number; openTag: string } | undefined;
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
      if (!recoverUnclosed) {
        normalized += text.slice(envelopeCursor, start);
        pending = true;
        envelopeCursor = text.length;
        openEncodedEnvelope = { start, openTag: openMatch[0] };
      }
      break;
    }

    const end = closeMatch.index + closeMatch[0].length;
    normalized += text.slice(envelopeCursor, start);
    if (sourceCodeRegions.some((region) => region.start >= start && region.end <= end)) {
      envelopeCursor = end;
      continue;
    }
    normalized += text.slice(start, end).replace(encodedTransportBoundaryRe, "");
    envelopeCursor = end;
  }
  if (
    !recoverUnclosed &&
    incompleteEncodedStart !== undefined &&
    incompleteEncodedStart >= envelopeCursor
  ) {
    normalized += text.slice(envelopeCursor, incompleteEncodedStart);
    envelopeCursor = text.length;
    pending = true;
  }
  normalized += text.slice(envelopeCursor);

  const normalizedEnvelope = openEncodedEnvelope
    ? text.slice(openEncodedEnvelope.start).replace(encodedTransportBoundaryRe, "")
    : undefined;
  const openInvocationInEnvelope = normalizedEnvelope
    ? findOpenInvocationTag(normalizedEnvelope, 0, findCodeRegions(normalizedEnvelope))
    : undefined;
  const encodedJsonPrefix = normalizedEnvelope
    ? openInvocationJsonPrefix(normalizedEnvelope, openInvocationInEnvelope)
    : undefined;

  if (!/minimax:tool_call/i.test(normalized)) {
    return {
      text: normalized,
      pending,
      rescanWhileSuppressed: !recoverUnclosed && incompleteEncodedStart !== undefined,
      ...(openEncodedEnvelope ? { openEncodedEnvelope } : {}),
      ...(openInvocationInEnvelope ? { openInvocation: openInvocationInEnvelope } : {}),
      ...(encodedJsonPrefix ? { openInvocationJsonPrefix: encodedJsonPrefix } : {}),
      ...(!recoverUnclosed && incompleteEncodedStart !== undefined
        ? { incompleteEncodedStart }
        : {}),
    };
  }

  const codeRegions = findCodeRegions(normalized);
  const minimaxToolXmlRe = /(<invoke\b[^>]*>)|<\/?minimax:tool_call>/gi;
  let result = "";
  let cursor = 0;
  let openInvocation: MinimaxOpenInvocation | undefined;
  for (const match of normalized.matchAll(minimaxToolXmlRe)) {
    const start = match.index;
    if (start < cursor || isInsideCode(start, codeRegions)) {
      continue;
    }
    let end = start + match[0].length;
    if (match[1]) {
      const tag = parseXmlTagAt(normalized, start);
      if (!tag || tag.isTruncated) {
        if (!recoverUnclosed) {
          pending = true;
          result += normalized.slice(cursor, start);
          cursor = normalized.length;
          openInvocation = { start, tag: normalized.slice(start), partial: true };
        }
        continue;
      }
      if (tag.isSelfClosing) {
        end = tag.end;
      } else {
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
        if (!close && isInsideQuote && recoverUnclosed) {
          close = recoveryClose;
        }
        if (!close) {
          if (!recoverUnclosed) {
            pending = true;
            result += normalized.slice(cursor, start);
            cursor = normalized.length;
            openInvocation = { start, tag: normalized.slice(start, tag.end), partial: false };
          }
          continue;
        }
        end = close.index + close[0].length;
      }
    }
    result += normalized.slice(cursor, start);
    cursor = end;
  }
  if (!recoverUnclosed) {
    const incompleteInvocationStart = findIncompleteInvocationStart(normalized, codeRegions);
    if (incompleteInvocationStart !== undefined && incompleteInvocationStart >= cursor) {
      result += normalized.slice(cursor, incompleteInvocationStart);
      pending = true;
      openInvocation ??= {
        start: incompleteInvocationStart,
        tag: normalized.slice(incompleteInvocationStart),
        partial: true,
      };
    } else {
      result += normalized.slice(cursor);
    }
  } else {
    result += normalized.slice(cursor);
  }
  const resolvedOpenInvocation = openEncodedEnvelope ? openInvocationInEnvelope : openInvocation;
  const jsonPrefix = openEncodedEnvelope
    ? encodedJsonPrefix
    : openInvocationJsonPrefix(normalized, resolvedOpenInvocation);
  return {
    text: result,
    pending,
    rescanWhileSuppressed:
      !recoverUnclosed &&
      (incompleteEncodedStart !== undefined || openInvocation?.partial === true),
    ...(openEncodedEnvelope ? { openEncodedEnvelope } : {}),
    ...(resolvedOpenInvocation ? { openInvocation: resolvedOpenInvocation } : {}),
    ...(jsonPrefix ? { openInvocationJsonPrefix: jsonPrefix } : {}),
    ...(!recoverUnclosed && incompleteEncodedStart !== undefined ? { incompleteEncodedStart } : {}),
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
  /** An unclosed candidate can still change what the next append hides. */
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

export type RelevantMemoriesScan = {
  text: string;
  inMemoryBlock: boolean;
};

export function scanRelevantMemoriesTags(
  text: string,
  codeRegions?: ReturnType<typeof findCodeRegions>,
): RelevantMemoriesScan {
  if (!text || !MEMORY_TAG_QUICK_RE.test(text)) {
    return { text, inMemoryBlock: false };
  }
  const resolvedCodeRegions = codeRegions ?? findCodeRegions(text);
  MEMORY_TAG_RE.lastIndex = 0;

  let result = "";
  let lastIndex = 0;
  let inMemoryBlock = false;

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index;
    if (isInsideCode(idx, resolvedCodeRegions)) {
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

  return { text: result, inMemoryBlock };
}

export function stripRelevantMemoriesTags(text: string): string {
  return scanRelevantMemoriesTags(text).text;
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
