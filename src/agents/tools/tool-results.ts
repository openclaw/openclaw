import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { attachInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { MAX_TOOL_ERROR_TEXT_CHARS } from "../../../packages/agent-core/src/tool-error-text.js";
import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import { boundToolErrorText } from "../tool-error-text.js";

const encodedToolResultText = new WeakMap<object, string>();

export function readEncodedToolResultText(result: AgentToolResult<unknown>): string | undefined {
  return encodedToolResultText.get(result);
}

export function textResult<TDetails>(text: string, details: TDetails): AgentToolResult<TDetails> {
  return {
    content: [{ type: "text", text }],
    details,
  };
}

function boundErrorPayload(payload: unknown): unknown {
  if (
    !isRecord(payload) ||
    payload.status !== "error" ||
    typeof payload.error !== "string" ||
    payload.error.length <= MAX_TOOL_ERROR_TEXT_CHARS
  ) {
    return payload;
  }
  return { ...payload, error: boundToolErrorText(payload.error) };
}

export function jsonResult<TDetails>(payload: TDetails): AgentToolResult<TDetails> {
  const text = JSON.stringify(boundErrorPayload(payload));
  const result = textResult(text, payload);
  if (text?.length >= 65_536) {
    encodedToolResultText.set(result, text);
  }
  return result;
}

export function memoryRecallResult<TDetails>(
  payload: TDetails,
  untrusted: boolean,
): AgentToolResult<TDetails> {
  const result = jsonResult(payload);
  return untrusted ? attachInternalToolResultContentSource(result, "untrusted-memory") : result;
}

function stringifyToolPayload(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  try {
    const encoded = JSON.stringify(payload);
    if (typeof encoded === "string") {
      return encoded;
    }
  } catch {}
  return String(payload);
}

export function payloadTextResult<TDetails>(payload: TDetails): AgentToolResult<TDetails> {
  return textResult(stringifyToolPayload(payload), payload);
}

export function failText(text: string): AgentToolResult<unknown> {
  return textResult(text, { status: "failed", error: text });
}
