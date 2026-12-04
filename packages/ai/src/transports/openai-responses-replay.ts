import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Api, ToolCall } from "../types.js";
import { parseJsonObjectPreservingUnsafeIntegers } from "./json-unsafe-integers.js";
import type { ReplayableResponseReasoningItem } from "./openai-responses-contracts.js";

export function normalizeOpenAIResponsesReasoningReplayItem(
  item: ReplayableResponseReasoningItem,
  api: Api,
): ReplayableResponseReasoningItem {
  if (api === "openai-chatgpt-responses") {
    return Array.isArray(item.summary) ? item : { ...item, summary: [] };
  }
  // Match storage's reasoning privacy shape and order before publishing or replaying.
  return {
    id: item.id,
    type: "reasoning",
    summary: [],
    ...(Array.isArray(item.content) && item.content.length === 0 ? { content: [] } : {}),
    status: item.status,
    encrypted_content: item.encrypted_content,
  };
}

const OPENAI_TOOL_ARGUMENT_MAX_CHARS = 1_048_576;

function fitsOpenAIToolArgumentLimit(text: string): boolean {
  if (text.length <= OPENAI_TOOL_ARGUMENT_MAX_CHARS) {
    return true;
  }
  // Responses counts Unicode code points. JavaScript's length counts UTF-16 code units.
  let count = 0;
  for (const _ of text) {
    if (++count > OPENAI_TOOL_ARGUMENT_MAX_CHARS) {
      return false;
    }
  }
  return true;
}

// Compact JSON strings individually. Reserializing the whole object would lose numeric
// lexemes, duplicate keys and their order. Escaped quotes stay inside their string.
function compactSavedToolArguments(raw: string): string {
  try {
    // A corrupt saved signature must never become a different, valid tool call.
    JSON.parse(raw);
  } catch {
    return raw;
  }
  const parts: string[] = [];
  const whitespace = /[ \t\r\n]+/g;
  let start = 0;
  let inString = false;
  for (const match of raw.matchAll(/\\[\s\S]|"/g)) {
    if (match[0] !== '"') {
      continue;
    }
    if (inString) {
      const literal = raw.slice(start - 1, match.index + 1);
      parts.push(literal.includes("\\") ? JSON.stringify(JSON.parse(literal)) : literal);
    } else {
      parts.push(raw.slice(start, match.index).replace(whitespace, ""));
    }
    start = match.index + 1;
    inString = !inString;
  }
  parts.push(raw.slice(start).replace(whitespace, ""));
  return parts.join("");
}

/** Replay original bytes only while the normalized arguments still match the saved call. */
export function replayOpenAIResponsesToolArguments(
  block: ToolCall,
  options: { providerStyle: boolean; sameModel: boolean; provider: string },
): { value: string; compacted?: true } {
  const value = options.providerStyle
    ? JSON.stringify(block.arguments)
    : typeof block.arguments === "string"
      ? block.arguments
      : JSON.stringify(block.arguments ?? {});
  const signature = options.sameModel && block.argumentsSignature;
  if (!signature || signature.value !== value || typeof signature.raw !== "string") {
    return { value };
  }
  const raw = signature.raw;
  if (options.provider === "openai" && !fitsOpenAIToolArgumentLimit(raw)) {
    const compact = compactSavedToolArguments(raw);
    if (fitsOpenAIToolArgumentLimit(compact)) {
      return { value: compact, compacted: true };
    }
  }
  return { value: raw };
}

/** New transcripts retain exact bytes; legacy callers may still replay normalized values. */
export function normalizeOpenAIResponsesToolArguments(value: unknown, replayed: unknown): unknown {
  if (isRecord(replayed) && replayed.arguments === value) {
    return value;
  }
  const args = parseJsonObjectPreservingUnsafeIntegers(value);
  return args ? JSON.stringify(args) : value;
}
