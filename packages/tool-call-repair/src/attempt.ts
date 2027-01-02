import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as readTrimmedString } from "@openclaw/normalization-core/string-coerce";
import type {
  PlainTextToolCallNameMatcher,
  PlainTextToolCallProtectedRangeResolver,
} from "./contracts.js";
import { parseStandalonePlainTextToolCallBlocks } from "./payload.js";
import { extractStandaloneCandidate } from "./stream-normalizer-snapshot.js";

type ToolCallShapedTextDetection = {
  kind: "json_tool_call" | "xml_tool_call" | "bracketed_tool_call" | "react_action";
  toolName?: string;
};

const TOOL_TEXT_PREFILTER_RE =
  /(?:tool[_\s-]?calls?|function[_\s-]?call|["'](?:name|tool_name|function|arguments|args|input|parameters|tool_calls)["']|<\s*tool_call\b|Action\s*:|\[END_TOOL_REQUEST\])/i;
const MAX_SCAN_CHARS = 20_000;
const MAX_JSON_CANDIDATES = 20;
const MAX_JSON_CANDIDATE_CHARS = 8_000;
const MAX_ATTEMPT_CHARS = 256_000;
const MAX_OPENERS = 16;
const OPENER_RE = /(?:^|[\r\n])[ \t]*<function=([\w.:-]{1,120})>\s*<parameter=/gi;

function readToolName(record: Record<string, unknown>): string | undefined {
  return (
    readTrimmedString(record.name) ??
    readTrimmedString(record.tool_name) ??
    readTrimmedString(record.tool) ??
    readTrimmedString(record.function_name)
  );
}

function hasToolArgs(record: Record<string, unknown>): boolean {
  const parameters = asOptionalRecord(record.parameters);
  return (
    "arguments" in record ||
    "args" in record ||
    "input" in record ||
    ("parameters" in record &&
      typeof record.description !== "string" &&
      record.type !== "function" &&
      parameters?.type !== "object" &&
      !asOptionalRecord(parameters?.properties))
  );
}

function classifyJsonValue(
  value: unknown,
  hasToolName?: PlainTextToolCallNameMatcher["hasExactName"],
): ToolCallShapedTextDetection | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const detection = classifyJsonValue(item, hasToolName);
      if (detection) {
        return detection;
      }
    }
    return null;
  }

  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }

  const toolCalls = record.tool_calls ?? record.toolCalls;
  if (Array.isArray(toolCalls)) {
    return (
      classifyJsonValue(toolCalls, hasToolName) ?? (hasToolName ? null : { kind: "json_tool_call" })
    );
  }

  const functionRecord = asOptionalRecord(
    record.function ?? record.function_call ?? record.functionCall,
  );
  if (functionRecord) {
    if (record.type === "function" && "parameters" in functionRecord) {
      return null;
    }
    const toolName = readToolName(functionRecord);
    if (toolName && (hasToolName?.(toolName) ?? true) && hasToolArgs(functionRecord)) {
      return { kind: "json_tool_call", toolName };
    }
  }

  const toolName = readToolName(record);
  if (toolName && hasToolName && !hasToolName(toolName)) {
    return null;
  }
  if (toolName && hasToolArgs(record)) {
    return { kind: "json_tool_call", toolName };
  }

  const type = readTrimmedString(record.type)?.toLowerCase();
  if (
    toolName &&
    (type === "tool_call" ||
      type === "toolcall" ||
      type === "tooluse" ||
      type === "tool_use" ||
      type === "function_call" ||
      type === "functioncall")
  ) {
    return { kind: "json_tool_call", toolName };
  }

  return null;
}

function* iterateJsonCandidates(text: string): Generator<string> {
  const fenceRe = /```(?:json|tool|tool_call|function_call)?[^\n\r]*[\r\n]([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenceRe)) {
    const candidate = match[1]?.trim();
    if (candidate && candidate.length <= MAX_JSON_CANDIDATE_CHARS) {
      yield candidate;
    }
  }

  let count = 0;
  for (let index = 0; index < text.length && count < MAX_JSON_CANDIDATES; index += 1) {
    const ch = text[index];
    if (ch !== "{" && ch !== "[") {
      continue;
    }
    const fragment = extractBalancedJsonPrefix(
      text.slice(index, index + MAX_JSON_CANDIDATE_CHARS + 1),
    );
    if (!fragment) {
      continue;
    }
    const candidate = fragment.json;
    if (candidate.length > 1) {
      count += 1;
      yield candidate;
    }
    index += fragment.endIndex;
  }
}

function detectJsonToolCall(text: string): ToolCallShapedTextDetection | null {
  for (const candidate of iterateJsonCandidates(text)) {
    try {
      const detection = classifyJsonValue(JSON.parse(candidate));
      if (detection) {
        return detection;
      }
    } catch {}
  }
  return null;
}

function detectXmlToolCall(text: string): ToolCallShapedTextDetection | null {
  if (!/<\s*tool_call\b/i.test(text)) {
    return null;
  }
  if (!/<\s*function=/i.test(text) && !/["']name["']\s*:\s*["'][^"']{1,120}["']/i.test(text)) {
    return null;
  }
  const toolName =
    /<\s*function=([A-Za-z0-9_.:-]{1,120})\b/i.exec(text)?.[1] ??
    /["']name["']\s*:\s*["']([^"']{1,120})["']/i.exec(text)?.[1]?.trim();
  return { kind: "xml_tool_call", ...(toolName ? { toolName } : {}) };
}

const LEGACY_TOOL_CALL_OPEN_RE = /\[\s*TOOL_CALL\s*\]\s*{/gi;
const LEGACY_TOOL_NAME_RE = /\btool\s*=>\s*["']([A-Za-z_][A-Za-z0-9_.:-]{0,119})["']/gi;
const LEGACY_ARGS_RE = /\bargs\s*=>/gi;
const LEGACY_FIELD_GAP_CHARS = 8_000;

function findLegacyBracketedToolName(text: string): string | undefined {
  const argsStarts = Array.from(text.matchAll(LEGACY_ARGS_RE), (match) => match.index);
  const callable: Array<{ start: number; name: string }> = [];
  let nextArgs = 0;
  for (const match of text.matchAll(LEGACY_TOOL_NAME_RE)) {
    const end = match.index + match[0].length;
    while (nextArgs < argsStarts.length && argsStarts[nextArgs]! < end) {
      nextArgs += 1;
    }
    if (nextArgs < argsStarts.length && argsStarts[nextArgs]! - end <= LEGACY_FIELD_GAP_CHARS) {
      callable.push({ start: match.index, name: match[1]! });
    }
  }
  let nextCallable = 0;
  for (const opener of text.matchAll(LEGACY_TOOL_CALL_OPEN_RE)) {
    const end = opener.index + opener[0].length;
    while (nextCallable < callable.length && callable[nextCallable]!.start < end) {
      nextCallable += 1;
    }
    const tool = callable[nextCallable];
    if (!tool) {
      return undefined;
    }
    if (tool.start - end <= LEGACY_FIELD_GAP_CHARS) {
      return tool.name;
    }
  }
  return undefined;
}

const REPLAY_TOOL_CALL_OPEN = String.raw`\[tool call id=[^\s\]]{0,256} name=([A-Za-z_][A-Za-z0-9_.:-]{0,119})\][ \t]*(?=\{)`;
const REPLAY_TOOL_CALL_OPEN_RE = new RegExp(REPLAY_TOOL_CALL_OPEN);
const REPLAY_TOOL_CALL_NEXT_RE = new RegExp(String.raw`\s*${REPLAY_TOOL_CALL_OPEN}`, "y");

function detectBracketedToolCall(text: string): ToolCallShapedTextDetection | null {
  const toolName = findLegacyBracketedToolName(text) ?? REPLAY_TOOL_CALL_OPEN_RE.exec(text)?.[1];
  if (toolName) {
    return { kind: "bracketed_tool_call", toolName };
  }

  const match =
    /^\s*\[([A-Za-z_][A-Za-z0-9_.:-]{0,119})\]\s+[\s\S]*?\[END_TOOL_REQUEST\]\s*$/i.exec(text);
  if (!match?.[1]) {
    return null;
  }
  return { kind: "bracketed_tool_call", toolName: match[1] };
}

function detectReactAction(text: string): ToolCallShapedTextDetection | null {
  const match =
    /(?:^|\n)[^\S\n]*Action\s*:\s*([A-Za-z_][A-Za-z0-9_.:-]{0,119})[^\S\n]*\n\s*Action Input\s*:/i.exec(
      text,
    );
  if (!match?.[1]) {
    return null;
  }
  return { kind: "react_action", toolName: match[1] };
}

export function detectToolCallShapedText(text: string): ToolCallShapedTextDetection | null {
  const trimmed = text.slice(0, MAX_SCAN_CHARS).trim();
  if (!trimmed || !TOOL_TEXT_PREFILTER_RE.test(trimmed)) {
    return null;
  }
  return (
    detectBracketedToolCall(trimmed) ??
    detectXmlToolCall(trimmed) ??
    detectJsonToolCall(trimmed) ??
    detectReactAction(trimmed)
  );
}

export function findOpenTextToolCallNames(
  message: unknown,
  resolveProtectedRanges?: PlainTextToolCallProtectedRangeResolver,
): string[] {
  const text = extractStandaloneCandidate(message)?.text ?? "";
  const close =
    text.length <= MAX_ATTEMPT_CHARS && /([\r\n][ \t]*)?<\/parameter>\s*<\/function>/i.exec(text);
  if (
    !close ||
    !close[1] ||
    !/^\s*(?:<\/?tool_calls?>\s*)*$/i.test(text.slice(close.index + close[0].length))
  ) {
    return [];
  }
  const ranges = (resolveProtectedRanges?.(text) ?? []).toSorted((a, b) => a.start - b.start);
  const endingStart = close.index + close[1].length;
  if (ranges.some((range) => range.end > endingStart)) {
    return [];
  }
  let nextRange = 0;
  const isProtected = (offset: number) => {
    while ((ranges[nextRange]?.end ?? Infinity) <= offset) {
      nextRange += 1;
    }
    return (ranges[nextRange]?.start ?? Infinity) <= offset;
  };
  const names: string[] = [];
  for (const { 0: raw, 1: name = "", index } of text.matchAll(OPENER_RE)) {
    if (
      isProtected(index + raw.indexOf("<")) ||
      isProtected(index + raw.length - "<parameter=".length)
    ) {
      continue;
    }
    if (names.push(name) > MAX_OPENERS) {
      return [];
    }
  }
  return names;
}

function unwrapToolCallTag(text: string): string | undefined {
  const open = /^<(tool_calls?|function_call)>/i.exec(text);
  if (!open) {
    return undefined;
  }
  const close = `</${open[1]!}>`;
  if (text.length < open[0].length + close.length) {
    return undefined;
  }
  if (text.slice(-close.length).toLowerCase() !== close.toLowerCase()) {
    return undefined;
  }
  return text.slice(open[0].length, text.length - close.length).trim();
}

function findReplayNotationCallName(
  text: string,
  hasToolName: PlainTextToolCallNameMatcher["hasExactName"],
): string | undefined {
  let offered: string | undefined;
  for (let offset = 0; offset < text.length;) {
    REPLAY_TOOL_CALL_NEXT_RE.lastIndex = offset;
    const open = REPLAY_TOOL_CALL_NEXT_RE.exec(text);
    const argsStart = REPLAY_TOOL_CALL_NEXT_RE.lastIndex;
    const args = open && extractBalancedJsonPrefix(text.slice(argsStart));
    if (!open || !args || !asOptionalRecord(safeParseJson(args.json))) {
      return undefined;
    }
    offered ??= hasToolName(open[1]!) ? open[1] : undefined;
    offset = argsStart + args.endIndex + 1;
  }
  return offered;
}

const MINIMAX_TRANSPORT_BOUNDARY_RE = /\]?<\]minimax\[>\[/gi;
const ENCODED_MINIMAX_JSON_LOOKAHEAD_RE = /\s*(?:(?:\]?<\]minimax\[>\[)\s*)*[{[]/iy;

function parseEncodedInvokeHeader(
  text: string,
  start: number,
): { end: number; isSelfClosing: boolean; name?: string } | undefined {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let close = -1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "<") {
      return undefined;
    } else if (ch === ">") {
      close = i;
      break;
    }
  }
  if (close === -1) {
    return undefined;
  }
  const inner = text.slice(start, close);
  const isSelfClosing = /\/\s*$/.test(inner);
  const attrs = isSelfClosing ? inner.replace(/\/\s*$/, "") : inner;
  const nameMatch = /^\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/i.exec(attrs);
  const name = nameMatch?.[1] ?? nameMatch?.[2];
  return { end: close + 1, isSelfClosing, ...(name ? { name } : {}) };
}

function findClosingEncodedTag(
  text: string,
  contentStart: number,
  tagName: "tool_call" | "invoke",
): { start: number; end: number } | undefined {
  ENCODED_MINIMAX_JSON_LOOKAHEAD_RE.lastIndex = contentStart;
  let isInsideQuote: ((pos: number) => boolean) | undefined;
  if (ENCODED_MINIMAX_JSON_LOOKAHEAD_RE.test(text)) {
    let quote: '"' | "'" | null = null;
    let escaped = false;
    let cursor = contentStart;
    isInsideQuote = (end: number) => {
      for (; cursor < end; cursor += 1) {
        const ch = text[cursor];
        if (quote) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === quote) {
            quote = null;
          }
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        }
      }
      return quote !== null;
    };
  }
  const closeRe = new RegExp(String.raw`(?:\]?<\]minimax\[>\[)?<\/${tagName}>`, "gi");
  closeRe.lastIndex = contentStart;
  let close = closeRe.exec(text);
  if (isInsideQuote) {
    while (close && isInsideQuote(close.index)) {
      close = closeRe.exec(text);
    }
  }
  return close ? { start: close.index, end: close.index + close[0].length } : undefined;
}

function findEncodedMinimaxCallName(
  text: string,
  hasToolName: PlainTextToolCallNameMatcher["hasExactName"],
  allowPlainInvoke = false,
): string | undefined {
  const openRe = allowPlainInvoke
    ? /(?:\]?<\]minimax\[>\[)?<invoke(?=[\s>])/iy
    : /\]?<\]minimax\[>\[<(tool_call|invoke)(?=[\s>])/iy;
  let cursor = 0;
  let matchedAny = false;
  let firstAllowed: string | undefined;
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
      cursor += 1;
    }
    if (cursor >= text.length) {
      break;
    }
    openRe.lastIndex = cursor;
    const open = openRe.exec(text);
    if (!open) {
      return undefined;
    }
    matchedAny = true;
    const tagKind = allowPlainInvoke ? "invoke" : open[1]?.toLowerCase();
    const afterName = openRe.lastIndex;
    if (tagKind === "invoke") {
      const header = parseEncodedInvokeHeader(text, afterName);
      if (!header?.name) {
        return undefined;
      }
      if (header.isSelfClosing) {
        cursor = header.end;
      } else {
        const close = findClosingEncodedTag(text, header.end, "invoke");
        if (!close) {
          return undefined;
        }
        cursor = close.end;
      }
      if (!firstAllowed && hasToolName(header.name)) {
        firstAllowed = header.name;
      }
      continue;
    }
    if (text[afterName] !== ">") {
      return undefined;
    }
    const close = findClosingEncodedTag(text, afterName + 1, "tool_call");
    if (!close) {
      return undefined;
    }
    const inner = text.slice(afterName + 1, close.start).trim();
    const innerName =
      findEncodedMinimaxCallName(inner, hasToolName, true) ??
      classifyJsonValue(
        safeParseJson(inner.replace(MINIMAX_TRANSPORT_BOUNDARY_RE, "")),
        hasToolName,
      )?.toolName;
    if (!innerName) {
      return undefined;
    }
    firstAllowed ??= innerName;
    cursor = close.end;
  }
  return matchedAny ? firstAllowed : undefined;
}

function findStructuredCallName(
  text: string,
  hasToolName: PlainTextToolCallNameMatcher["hasExactName"],
): string | undefined {
  const unwrapped = unwrapToolCallTag(text);
  const encodedName = findEncodedMinimaxCallName(unwrapped ?? text, hasToolName);
  if (encodedName) {
    return encodedName;
  }
  const body = unwrapped ?? text;
  const replayed = findReplayNotationCallName(body, hasToolName);
  if (replayed) {
    return replayed;
  }
  const detection = classifyJsonValue(safeParseJson(body), hasToolName);
  if (detection?.toolName) {
    return detection.toolName;
  }
  const block = parseStandalonePlainTextToolCallBlocks(body)?.find((call) =>
    hasToolName(call.name),
  );
  if (block) {
    return block.name;
  }
  const invoke =
    /^<(invoke|tool_call|function_call)\s+name=["']([^"']+)["']\s*>[\s\S]*<\/\1>$/i.exec(body);
  if (invoke && hasToolName(invoke[2] ?? "")) {
    return invoke[2];
  }
  const action =
    /^Action[ \t]*:[ \t]*([A-Za-z_][A-Za-z0-9_.:-]{0,119})[ \t]*\r?\n[ \t]*Action Input[ \t]*:[ \t]*([\s\S]+)$/i.exec(
      body,
    );
  if (action) {
    const input = action[2]?.trim() ?? "";
    return hasToolName(action[1] ?? "") &&
      Boolean(input) &&
      (!/^[{["]|[\r\n]/.test(input) || safeParseJson(input) !== undefined)
      ? action[1]
      : undefined;
  }
  const legacy =
    /^\[\s*TOOL_CALL\s*\]\s*\{\s*tool\s*=>\s*(["'])([A-Za-z_][A-Za-z0-9_.:-]{0,119})\1\s*,\s*args\s*=>\s*(\{[\s\S]*\})\s*\}\s*\[\s*\/TOOL_CALL\s*\]$/i.exec(
      body,
    );
  return legacy && hasToolName(legacy[2] ?? "") && asOptionalRecord(safeParseJson(legacy[3] ?? ""))
    ? legacy[2]
    : undefined;
}

function splitTrailingFence(text: string): { prefix: string; body: string } | undefined {
  const marker = text.slice(-3);
  if (marker !== "```" && marker !== "~~~") {
    return undefined;
  }
  let closeLineStart = text.length - 3;
  while (
    closeLineStart > 0 &&
    (text[closeLineStart - 1] === " " || text[closeLineStart - 1] === "\t")
  ) {
    closeLineStart -= 1;
  }
  const closeNewline = closeLineStart - 1;
  if (closeNewline < 0 || text[closeNewline] !== "\n") {
    return undefined;
  }
  const openLine = /[ \t]*(```|~~~)(?:json|xml)?[ \t]*\r?\n/iy;
  for (let lineStart = 0; lineStart <= closeNewline;) {
    openLine.lastIndex = lineStart;
    const open = openLine.exec(text);
    const bodyStart = openLine.lastIndex;
    if (open?.[1] === marker && bodyStart <= closeNewline) {
      const bodyEnd =
        closeNewline > bodyStart && text[closeNewline - 1] === "\r"
          ? closeNewline - 1
          : closeNewline;
      return {
        prefix: text.slice(0, Math.max(0, lineStart - 1)),
        body: text.slice(bodyStart, bodyEnd),
      };
    }
    const nextNewline = text.indexOf("\n", lineStart);
    if (nextNewline < 0) {
      break;
    }
    lineStart = nextNewline + 1;
  }
  return undefined;
}

export function findPlainTextToolCallName(
  text: string,
  hasToolName: PlainTextToolCallNameMatcher["hasExactName"],
): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_ATTEMPT_CHARS) {
    return undefined;
  }
  const toolName = findStructuredCallName(trimmed, hasToolName);
  if (toolName) {
    return toolName;
  }
  const fence = splitTrailingFence(trimmed);
  const trailing = /^([^\n]+)\n\s*((?:<|\{|\[|\]?<\]minimax\[>\[|Action\s*:)[\s\S]*)$/i.exec(
    trimmed,
  );
  const prefix = (fence?.prefix ?? trailing?.[1] ?? "").trim();
  const body = fence?.body ?? trailing?.[2];
  const announcement = /^(?:I(?:'ll| will| am going to)|Let me) (.+?)(?: now)?[.!:]?$/i.exec(
    prefix,
  )?.[1];
  const announcedTool =
    /^(?:call|invoke|run|execute|use) (?:the )?([A-Za-z_][A-Za-z0-9_.:-]*)(?: tool)?$/i.exec(
      announcement ?? "",
    )?.[1];
  const fileAnnouncement = /^(?:create|read|write|update|delete) the file$/i.test(
    announcement ?? "",
  );
  const toolLabel = /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(prefix) && hasToolName(prefix);
  if (!body || (prefix && !toolLabel && !hasToolName(announcedTool ?? "") && !fileAnnouncement)) {
    return undefined;
  }
  return findStructuredCallName(body.trim(), hasToolName);
}

export function classifyPlainTextToolCall(
  text: string,
  offeredNames: ReadonlySet<string>,
  resolveName: (name: string) => string | null,
): { name?: string } | undefined {
  const body = text.trim();
  if (!body || body.length > MAX_ATTEMPT_CHARS) {
    return undefined;
  }
  const header = /^\[tool call id=([^\s\]]{1,256}) name=([\w.:-]{1,120})\][ \t]*(?=\{)/.exec(body);
  if (header) {
    const args = body.slice(header[0].length);
    const json = extractBalancedJsonPrefix(args);
    if (!json || !asOptionalRecord(safeParseJson(json.json))) {
      return undefined;
    }
    const tail = args.slice(json.endIndex + 1).trimStart();
    const [, id, name] = header;
    const resultHeader = `[tool result id=${id} name=${name}]`;
    const paired = tail.startsWith(resultHeader) && /^\s/.test(tail.slice(resultHeader.length));
    if (!tail || paired) {
      return name && offeredNames.has(name) ? { name } : paired ? {} : undefined;
    }
  }
  const raw = offeredNames.size
    ? findPlainTextToolCallName(body, (name) => Boolean(resolveName(name)))
    : undefined;
  const name = raw && resolveName(raw);
  return name ? { name } : undefined;
}
