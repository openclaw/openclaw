import { extractErrorCode, readErrorName } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logError } from "../logger.js";
import { findExternalContentFrames } from "../security/external-content.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { getToolResultSpillDetails } from "./embedded-agent-runner/tool-result-truncation.js";
import {
  writePrivateTempFile,
  type PrivateTempFileOptions,
} from "./sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "./sessions/tools/tool-contracts.js";
import { isExecLikeToolName } from "./tool-error-summary.js";
import { resolveToolResultFailureKind } from "./tool-result-error.js";

const MAX_TOOL_ERROR_TEXT_CHARS = 2_000;
const KEPT_TOOL_ERROR_TEXT_CHARS = 1_500;
const MAX_ERROR_IDENTITY_CHARS = 100;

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
  { maxChars = MAX_TOOL_ERROR_TEXT_CHARS, originalChars = text.length } = {},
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

type ToolErrorSource = {
  toolName: string;
  toolCallId?: string;
  sessionKey?: string;
  /** Session-owned place for the full error. Without an owner or sandbox no reader could open it. */
  spill?: PrivateTempFileOptions | false;
  /** The same failure after the general limit, whose saved file is reused. */
  bounded?: object;
};

/** The shared log gets the size and location only: its readers may not have access to the chat. */
async function saveFullError(source: ToolErrorSource, text: string): Promise<string | undefined> {
  const label = `[tools] ${source.toolName} failed${source.toolCallId ? ` (call ${source.toolCallId})` : ""}`;
  const { spill } = source;
  let path = source.bounded && getToolResultSpillDetails(source.bounded)?.path;
  if (
    !path &&
    spill &&
    (spill.owner || spill.sandbox) &&
    !isIncognitoSessionKey(source.sessionKey)
  ) {
    try {
      path = await writePrivateTempFile("openclaw-tool-result", text, spill);
    } catch (error) {
      logError(`${label}: could not save the full error: ${formatErrorMessage(error)}`);
    }
  }
  logError(`${label}: ${text.length} character error shortened${path ? `, saved to ${path}` : ""}`);
  return path;
}

const describeFile = (path: string | undefined) => (path ? formatFullOutputFooter(path) : "");

export async function presentToolError(
  source: ToolErrorSource & { text: string; error?: unknown },
): Promise<string> {
  if (!isOversizedToolErrorText(source.text)) {
    return source.text;
  }
  const identity = [readErrorName(source.error), extractErrorCode(source.error)].filter(
    (part): part is string =>
      Boolean(part) && part !== "Error" && !source.text.includes(String(part)),
  );
  const text = identity.length > 0 ? `${identity.join(" ")}: ${source.text}` : source.text;
  return shortenToolErrorText(text, describeFile(await saveFullError(source, text)));
}

const serializedLength = (value: unknown) => JSON.stringify(value)?.length ?? 0;

function shortenErrorValue(value: unknown, note: string, maxChars: number): unknown {
  if (typeof value === "string") {
    return shortenToolErrorText(value, note, { maxChars: maxChars - 2 });
  }
  const fields = isRecord(value) ? value : {};
  const identity = Object.fromEntries(
    ["code", "name", "status", "type"].flatMap((key) => {
      const field = fields[key];
      return (typeof field === "number" || typeof field === "string") &&
        serializedLength(field) <= MAX_ERROR_IDENTITY_CHARS
        ? [[key, field]]
        : [];
    }),
  );
  const encoded = JSON.stringify(value);
  const message = shortenToolErrorText(
    typeof fields.message === "string" ? fields.message : encoded,
    note,
    {
      maxChars: maxChars - serializedLength({ ...identity, message: "" }),
      originalChars: encoded.length,
    },
  );
  return { ...identity, message };
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = text.startsWith("{") ? JSON.parse(text) : undefined;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type DeliverableToolResult = { content: unknown[]; details?: unknown; isError?: boolean };

const isTextBlock = (block: unknown): block is { type: "text"; text: string } =>
  isRecord(block) && block.type === "text" && typeof block.text === "string";

function resolveErrorShape(
  result: DeliverableToolResult,
  toolName: string,
): "text" | "payload" | undefined {
  if (isExecLikeToolName(toolName)) {
    return undefined;
  }
  const outer = isRecord(result.details) ? result.details : {};
  if (Object.keys(outer).length === 0) {
    return result.isError === true ? "text" : undefined;
  }
  // Tool Search wraps the called tool's result, and its details decide what the content is.
  const called = isRecord(outer.result) ? outer.result.details : undefined;
  const details = isRecord(called) ? called : outer;
  if (details.status === "error") {
    return "text";
  }
  const kind = resolveToolResultFailureKind({ details });
  return kind !== undefined && kind !== "blocked" && typeof details.exitCode !== "number"
    ? "payload"
    : undefined;
}

/**
 * Shortens the error in a failed tool result on its way to the model. Command output, refusals
 * and fields other than the error keep the general result limit.
 */
export async function presentToolErrorResult<T extends DeliverableToolResult>(
  result: T,
  source: ToolErrorSource,
): Promise<T> {
  const shape = resolveErrorShape(result, source.toolName);
  const text = result.content
    .flatMap((block) => (isTextBlock(block) ? [block.text] : []))
    .join("\n");
  if (!shape || !isOversizedToolErrorText(text)) {
    return result;
  }
  const payload = parseJsonRecord(text);
  if (!payload && shape === "payload") {
    return result;
  }
  let presented: string;
  let path: string | undefined;
  if (payload) {
    const { error, message } = payload;
    const sizes = [serializedLength(error), serializedLength(message)] as const;
    if (sizes[0] + sizes[1] <= MAX_TOOL_ERROR_TEXT_CHARS) {
      return result;
    }
    path = await saveFullError(source, text);
    const half = MAX_TOOL_ERROR_TEXT_CHARS / 2;
    const fit = (value: unknown, size: number, otherSize: number) => {
      const share = MAX_TOOL_ERROR_TEXT_CHARS - Math.min(otherSize, half);
      return size > share ? shortenErrorValue(value, describeFile(path), share) : value;
    };
    presented = JSON.stringify({
      ...payload,
      ...(error === undefined ? {} : { error: fit(error, sizes[0], sizes[1]) }),
      ...(message === undefined ? {} : { message: fit(message, sizes[1], sizes[0]) }),
    });
  } else {
    path = await saveFullError(source, text);
    presented = shortenToolErrorText(text, describeFile(path));
  }
  const first = result.content.findIndex(isTextBlock);
  return copyInternalToolResultState(result, {
    ...result,
    content: result.content.flatMap((block, index) =>
      index === first ? [{ type: "text", text: presented }] : isTextBlock(block) ? [] : [block],
    ),
    ...(path && (result.details === undefined || isRecord(result.details))
      ? { details: { ...result.details, spill: { path, chars: text.length } } }
      : {}),
  });
}
