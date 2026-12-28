import { extractErrorCode, readErrorName } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { logError } from "../logger.js";
import { findExternalContentFrames } from "../security/external-content.js";
import { getToolResultSpillDetails } from "./embedded-agent-runner/tool-result-truncation.js";
import { formatFullOutputFooter } from "./sessions/tools/tool-contracts.js";
import { isExecLikeToolName } from "./tool-error-summary.js";
import { resolveToolResultFailureKind } from "./tool-result-error.js";

const MAX_TOOL_ERROR_TEXT_CHARS = 2_000;
const KEPT_TOOL_ERROR_TEXT_CHARS = 1_500;
const STRUCTURED_PREFIX = "structuredContent:\n";

function keepToolErrorTextEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const reserved = `\n\n[... ${text.length} chars omitted]\n\n`.length;
  const kept = Math.max(0, maxChars - reserved);
  const tailChars = Math.floor(kept * 0.3);
  const head = sliceUtf16Safe(text, 0, kept - tailChars);
  const tail = tailChars > 0 ? sliceUtf16Safe(text, -tailChars) : "";
  return `${head}\n\n[... ${text.length - head.length - tail.length} chars omitted]\n\n${tail}`;
}

function boundToolErrorText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const segments: Array<{ text: string; marker: boolean }> = [];
  let markerChars = 0;
  let at = 0;
  for (const frame of findExternalContentFrames(text)) {
    const open = text.slice(frame.start, frame.bodyStart);
    const close = text.slice(frame.bodyEnd, frame.end);
    if (markerChars + open.length + close.length > maxChars / 2) {
      const omitted = `\n\n[... ${text.length - at} chars omitted]`;
      segments.push({ text: omitted, marker: true });
      markerChars += omitted.length;
      at = text.length;
      break;
    }
    segments.push(
      { text: text.slice(at, frame.start), marker: false },
      { text: open, marker: true },
      { text: text.slice(frame.bodyStart, frame.bodyEnd), marker: false },
      { text: close, marker: true },
    );
    markerChars += open.length + close.length;
    at = frame.end;
  }
  segments.push({ text: text.slice(at), marker: false });
  let remainingChars = maxChars - markerChars;
  const shares = new Map<(typeof segments)[number], string>();
  const cuttable = segments
    .filter((segment) => !segment.marker)
    .toSorted((left, right) => left.text.length - right.text.length);
  for (const [index, segment] of cuttable.entries()) {
    const kept = keepToolErrorTextEnds(
      segment.text,
      Math.max(0, Math.floor(remainingChars / (cuttable.length - index))),
    );
    shares.set(segment, kept);
    remainingChars -= kept.length;
  }
  return segments.map((segment) => shares.get(segment) ?? segment.text).join("");
}

const encodedLength = (text: string) => JSON.stringify(text).length - 2;

function isOversizedToolErrorText(text: string, maxChars = MAX_TOOL_ERROR_TEXT_CHARS): boolean {
  return text.length > maxChars || encodedLength(text) > maxChars;
}

function dropStackFrames(text: string): string {
  const marker = "Traceback (most recent call last):";
  const kept: string[] = [];
  let inTraceback = false;
  for (const line of text.split("\n")) {
    if (line.trimEnd().endsWith(marker)) {
      const prefix = line.slice(0, line.lastIndexOf(marker)).trimEnd();
      if (prefix) {
        kept.push(prefix);
      }
      inTraceback = true;
    } else if (inTraceback && /^\s/u.test(line)) {
      continue;
    } else if (!/^\s+at .*(?::\d+\)?|<anonymous>\)?|native\)?)\s*$/u.test(line)) {
      inTraceback &&= line === "";
      kept.push(line);
    }
  }
  return kept.join("\n");
}

function shortenToolErrorText(
  text: string,
  note: string,
  maxChars = MAX_TOOL_ERROR_TEXT_CHARS,
): string {
  const footer = `\n[Shortened from ${text.length} characters.${note ? ` ${note}` : ""}]`;
  const budget = Math.max(0, maxChars - encodedLength(footer));
  const core = dropStackFrames(text).trimEnd() || text;
  if (!isOversizedToolErrorText(core, budget)) {
    return `${core}${footer}`;
  }
  let limit = Math.min(budget, KEPT_TOOL_ERROR_TEXT_CHARS);
  while (true) {
    const bounded = boundToolErrorText(core, limit);
    const encoded = encodedLength(bounded);
    if (encoded <= budget || limit === 0) {
      return `${bounded}${footer}`;
    }
    limit = Math.floor((Math.min(limit, bounded.length) * budget) / encoded);
  }
}

type ToolErrorSource = { toolName: string; toolCallId?: string };

function logShortenedToolError({ toolName, toolCallId }: ToolErrorSource, chars: number): void {
  const call = toolCallId ? ` (call ${toolCallId})` : "";
  logError(`[tools] ${toolName} failed${call}: ${chars} character error shortened for the model`);
}

export function presentToolError(
  source: ToolErrorSource & { text: string; error?: unknown },
): string {
  const { text, error } = source;
  if (!isOversizedToolErrorText(text)) {
    return text;
  }
  logShortenedToolError(source, text.length);
  const identity = [readErrorName(error), extractErrorCode(error)].filter(
    (part): part is string => Boolean(part) && part !== "Error" && !text.includes(String(part)),
  );
  return shortenToolErrorText(identity.length > 0 ? `${identity.join(" ")}: ${text}` : text, "");
}

function shortenStrings(value: unknown, note: string, maxChars: number): unknown {
  const encoded = JSON.stringify(value);
  const start = Math.min(KEPT_TOOL_ERROR_TEXT_CHARS, maxChars);
  for (let limit = start; limit >= 100; limit = Math.floor(limit / 2)) {
    const shown: unknown = JSON.parse(encoded, (_key, item: unknown) =>
      typeof item === "string" && encodedLength(item) > limit + note.length
        ? shortenToolErrorText(item, note, limit + note.length)
        : item,
    );
    if (!isOversizedToolErrorText(JSON.stringify(shown), maxChars)) {
      return shown;
    }
  }
  return undefined;
}

function splitJson(text: string): { prefix: string; value: object } | undefined {
  const prefix = text.startsWith(STRUCTURED_PREFIX) ? STRUCTURED_PREFIX : "";
  try {
    const value: unknown = JSON.parse(text.slice(prefix.length));
    return typeof value === "object" && value !== null ? { prefix, value } : undefined;
  } catch {
    return undefined;
  }
}

function shortenErrorJson(
  text: string,
  { prefix, value }: { prefix: string; value: object },
  options: { whole: boolean; note: string; maxChars: number },
): string {
  const { error, message } = isRecord(value) ? value : {};
  const fields = options.whole
    ? value
    : {
        ...(error === undefined ? {} : { error }),
        ...(message === undefined ? {} : { message }),
      };
  if (!isOversizedToolErrorText(JSON.stringify(fields), options.maxChars)) {
    return text;
  }
  const shown = shortenStrings(fields, options.note, options.maxChars);
  if (shown === undefined) {
    return text;
  }
  return `${prefix}${JSON.stringify(isRecord(shown) ? { ...value, ...shown } : shown)}`;
}

type DeliverableToolResult = { content: unknown[]; details?: unknown; isError?: boolean };

const isTextBlock = (block: unknown): block is { type: "text"; text: string } =>
  isRecord(block) && block.type === "text" && typeof block.text === "string";

const joinText = (content: unknown[]) =>
  content.flatMap((block) => (isTextBlock(block) ? [block.text] : [])).join("\n");

function readErrorDetails(result: DeliverableToolResult, toolName: string) {
  if (isExecLikeToolName(toolName)) {
    return undefined;
  }
  const outer = isRecord(result.details) ? result.details : {};
  if (Object.keys(outer).length === 0) {
    return result.isError === true ? { status: "error" } : undefined;
  }
  const called = isRecord(outer.result) ? outer.result.details : undefined;
  const details = isRecord(called) ? called : outer;
  const failed = resolveToolResultFailureKind({ details });
  return failed && failed !== "blocked" && typeof details.exitCode !== "number"
    ? details
    : undefined;
}

export function presentToolErrorResult<T extends DeliverableToolResult>(
  raw: T,
  source: ToolErrorSource,
  bounded: T = raw,
): T {
  const details = readErrorDetails(raw, source.toolName);
  const fullText = joinText(raw.content);
  if (!details || !isOversizedToolErrorText(fullText)) {
    return bounded;
  }
  const savedPath = bounded === raw ? undefined : getToolResultSpillDetails(bounded)?.path;
  const savedNote = savedPath ? formatFullOutputFooter(savedPath) : "";
  const note = savedNote && joinText(bounded.content).includes(savedNote) ? savedNote : "";
  const blocks = raw.content
    .filter(isTextBlock)
    .map(({ text }) => ({ text, json: splitJson(text) }));
  const plainText = blocks.flatMap(({ text, json }) => (json ? [] : [text])).join("\n");
  if (plainText && details.status !== "error" && details.error !== plainText) {
    return bounded;
  }
  const parts = blocks.filter(({ json }) => json).length + (plainText ? 1 : 0);
  const maxChars = Math.floor(MAX_TOOL_ERROR_TEXT_CHARS / parts);
  const whole = typeof details.mcpServer === "string";
  const texts = blocks.flatMap(({ text, json }) =>
    json ? [shortenErrorJson(text, json, { whole, note, maxChars })] : [],
  );
  if (plainText) {
    texts.unshift(
      isOversizedToolErrorText(plainText, maxChars)
        ? shortenToolErrorText(plainText, note, maxChars)
        : plainText,
    );
  }
  const content = texts.map((text) => ({ type: "text", text }));
  if (joinText(content).length >= joinText(bounded.content).length) {
    return bounded;
  }
  logShortenedToolError(source, fullText.length);
  return copyInternalToolResultState(raw, {
    ...bounded,
    content: [...content, ...bounded.content.filter((block) => !isTextBlock(block))],
  });
}
