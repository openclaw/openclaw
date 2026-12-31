import { extractErrorCode, readErrorName } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { logError } from "../logger.js";
import {
  findExternalContentFrames,
  sanitizeExternalContentText,
} from "../security/external-content.js";
import { TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE } from "./embedded-agent-runner/tool-result-char-estimator.js";
import { estimateToolResultTextChars } from "./embedded-agent-runner/tool-result-text-budget.js";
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
  originalChars = text.length,
): string {
  const footer = `\n[Shortened from ${originalChars} characters.${note ? ` ${note}` : ""}]`;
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

type ToolErrorSource = { toolName: string; toolCallId?: string; reservedChars?: number };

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

type ErrorJson = { prefix: string; body: string; suffix: string; value: object };

const MAX_TOOL_STATUS_CHARS = 600;

export function shortenToolStatus(text: string): string {
  return isOversizedToolErrorText(text, MAX_TOOL_STATUS_CHARS)
    ? shortenToolErrorText(text, "", MAX_TOOL_STATUS_CHARS)
    : text;
}

export function presentToolErrors(source: ToolErrorSource, reasons: string[]): string {
  const text = reasons.join("\n");
  if (!isOversizedToolErrorText(text)) {
    return text;
  }
  logShortenedToolError(source, text.length);
  const separators = encodedLength("\n") * (reasons.length - 1);
  const maxChars = Math.floor((MAX_TOOL_ERROR_TEXT_CHARS - separators) / reasons.length);
  return reasons
    .map((reason) =>
      isOversizedToolErrorText(reason, maxChars)
        ? shortenToolErrorText(reason, "", maxChars)
        : reason,
    )
    .join("\n");
}

function parseErrorJson(text: string): ErrorJson | undefined {
  const [frame, ...others] = findExternalContentFrames(text);
  const framed = frame && others.length === 0 && frame.start === 0 && frame.end === text.length;
  const start = framed ? frame.bodyStart : 0;
  const end = framed ? frame.bodyEnd : text.length;
  const bodyStart = text.startsWith(STRUCTURED_PREFIX, start)
    ? start + STRUCTURED_PREFIX.length
    : start;
  const body = text.slice(bodyStart, end);
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null
      ? { prefix: text.slice(0, bodyStart), body, suffix: text.slice(end), value }
      : undefined;
  } catch {
    return undefined;
  }
}

function mapJsonStrings(text: string, map: (value: string) => string): string {
  return text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/gsu, (token, colon?: string) => {
    if (colon) {
      return token;
    }
    const value: string = JSON.parse(token);
    const changed = map(value);
    return changed === value ? token : JSON.stringify(changed);
  });
}

function shortenJsonText(text: string, note: string, maxChars: number): string {
  for (let limit = maxChars; limit >= 100; limit = Math.floor(limit / 2)) {
    const shown = mapJsonStrings(text, (item) =>
      encodedLength(item) > limit + note.length
        ? shortenToolErrorText(item, note, limit + note.length)
        : item,
    );
    if (!isOversizedToolErrorText(shown, maxChars)) {
      return shown;
    }
  }
  return text;
}

function readErrorFields(value: object): Record<string, unknown> {
  const { error, message, diagnostic, reason } = isRecord(value) ? value : {};
  return {
    ...(error === undefined ? {} : { error }),
    ...(message === undefined ? {} : { message }),
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function collapseErrorFields(
  fields: Record<string, unknown>,
  note: string,
  maxChars: number,
): string {
  const share = Math.floor(maxChars / 2 / Object.keys(fields).length);
  const reasons = Object.entries(fields).map(([key, field]) => {
    const text = typeof field === "string" ? field : JSON.stringify(field);
    return isOversizedToolErrorText(text, share)
      ? [key, shortenToolErrorText(text, note, share)]
      : [key, field];
  });
  return JSON.stringify(Object.fromEntries(reasons));
}

function shortenErrorJson(
  text: string,
  { prefix, body, suffix, value }: ErrorJson,
  options: { whole: boolean; note: string; maxChars: number; originalErrors: ReadonlySet<string> },
): string {
  const { note, maxChars } = options;
  const rebuild = (shown: string) =>
    `${prefix}${suffix ? sanitizeExternalContentText(shown) : shown}${suffix}`;
  const fields = readErrorFields(value);
  if (options.whole) {
    if (!isOversizedToolErrorText(text, maxChars)) {
      return text;
    }
    const bodyChars = maxChars - encodedLength(prefix + suffix);
    const shown = shortenJsonText(body, note, bodyChars);
    return rebuild(
      isOversizedToolErrorText(shown, bodyChars) && Object.keys(fields).length > 0
        ? collapseErrorFields(fields, note, bodyChars)
        : shown,
    );
  }
  // A formatter can relocate a diagnostic alongside a top-level message.
  // Budget every occurrence together, excluding the unrelated data.
  const data = Array.isArray(value)
    ? value
    : Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(fields, key)));
  const other = JSON.stringify(data);
  let moved = 0;
  if (options.originalErrors.size) {
    mapJsonStrings(other, (item) => {
      if (options.originalErrors.has(item)) {
        fields[moved++] = item;
      }
      return item;
    });
  }
  const encoded = JSON.stringify(fields);
  if (!isOversizedToolErrorText(encoded, maxChars)) {
    return text;
  }
  let shown = shortenJsonText(encoded, note, maxChars);
  if (isOversizedToolErrorText(shown, maxChars)) {
    shown = collapseErrorFields(fields, note, maxChars);
  }
  const shortened: Record<string, unknown> = JSON.parse(shown);
  let index = 0;
  const restored = moved
    ? JSON.parse(
        mapJsonStrings(other, (item) => {
          if (!options.originalErrors.has(item)) {
            return item;
          }
          const replacement = shortened[index++];
          return typeof replacement === "string" ? replacement : item;
        }),
      )
    : data;
  if (Array.isArray(value)) {
    return rebuild(JSON.stringify(restored));
  }
  return rebuild(JSON.stringify({ ...restored, ...readErrorFields(shortened) }));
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
  source: ToolErrorSource & { originalContent?: unknown[] },
  bounded: T = raw,
): T {
  const limit = MAX_TOOL_ERROR_TEXT_CHARS - (source.reservedChars ?? 0);
  const details = readErrorDetails(raw, source.toolName);
  const fullText = joinText(raw.content);
  if (!details || !isOversizedToolErrorText(fullText, limit)) {
    return bounded;
  }
  const savedPath = bounded === raw ? undefined : getToolResultSpillDetails(bounded)?.path;
  const savedNote = savedPath ? formatFullOutputFooter(savedPath) : "";
  const note = savedNote && joinText(bounded.content).includes(savedNote) ? savedNote : "";
  const blocks: Array<{ index: number; text: string; json?: ErrorJson }> = [];
  const merged = new Set<number>();
  for (const [index, block] of raw.content.entries()) {
    if (!isTextBlock(block)) {
      continue;
    }
    const json = parseErrorJson(block.text);
    const previous = blocks.at(-1);
    const follows = index === 0 ? false : isTextBlock(raw.content[index - 1]);
    if (!json && previous && !previous.json && follows) {
      previous.text += `\n${block.text}`;
      merged.add(index);
    } else {
      blocks.push({ index, text: block.text, json });
    }
  }
  const plainText = blocks.flatMap(({ text, json }) => (json ? [] : [text])).join("\n");
  const originalPlain: string[] = [];
  const originalErrors = new Set<string>();
  for (const block of source.originalContent ?? []) {
    if (!isTextBlock(block)) {
      continue;
    }
    const json = parseErrorJson(block.text);
    if (!json) {
      originalPlain.push(block.text);
    } else {
      for (const field of Object.values(readErrorFields(json.value))) {
        if (typeof field === "string") {
          originalErrors.add(field);
        }
      }
    }
  }
  const diagnostic = source.originalContent ? originalPlain.join("\n") : plainText;
  if (diagnostic && details.status !== "error" && details.error !== diagnostic) {
    return bounded;
  }
  const whole =
    typeof details.mcpServer === "string" ||
    (originalPlain.length > 0 &&
      !blocks.some(({ json }) => json && Object.keys(readErrorFields(json.value)).length > 0));
  const shown = new Map<number, string>();
  let remaining = limit - encodedLength("\n") * (blocks.length - 1);
  for (const [position, { index, text, json }] of blocks
    .toSorted((left, right) => encodedLength(left.text) - encodedLength(right.text))
    .entries()) {
    const maxChars = Math.floor(remaining / (blocks.length - position));
    const shortened = json
      ? shortenErrorJson(text, json, { whole, note, maxChars, originalErrors })
      : isOversizedToolErrorText(text, maxChars)
        ? shortenToolErrorText(text, note, maxChars)
        : text;
    shown.set(index, shortened);
    remaining -= Math.min(maxChars, encodedLength(shortened));
  }
  let content = raw.content.flatMap((block, index): unknown[] => {
    if (merged.has(index)) {
      return [];
    }
    const text = shown.get(index);
    return text !== undefined
      ? [{ ...(isRecord(block) ? block : {}), text }]
      : bounded.content.includes(block)
        ? [block]
        : [];
  });
  const presented = joinText(content);
  const boundedText = joinText(bounded.content);
  const countsWhole = whole || blocks.every((block) => !block.json);
  if (presented === fullText && !countsWhole) {
    return bounded;
  }
  const overLimit = countsWhole && isOversizedToolErrorText(presented, limit);
  const weight = (text: string) =>
    estimateToolResultTextChars(text, { minimumRawWeight: TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE });
  const overReaderBudget = bounded !== raw && weight(presented) > weight(boundedText);
  if (overLimit || overReaderBudget) {
    if (!isOversizedToolErrorText(boundedText, limit)) {
      return bounded;
    }
    const first = bounded.content.findIndex(isTextBlock);
    content = bounded.content.flatMap((block, index): unknown[] =>
      index === first
        ? [
            {
              type: "text",
              text: shortenToolErrorText(boundedText, note, limit, fullText.length),
            },
          ]
        : isTextBlock(block)
          ? []
          : [block],
    );
  }
  logShortenedToolError(source, fullText.length);
  return copyInternalToolResultState(raw, {
    ...bounded,
    content,
  });
}
