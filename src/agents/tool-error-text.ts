import { extractErrorCode, readErrorName } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isOversizedToolErrorText,
  MAX_TOOL_ERROR_TEXT_CHARS,
  shortenToolErrorText,
} from "../../packages/agent-core/src/tool-error-text.js";
import { logError } from "../logger.js";

const toolFailureLabel = (toolName: string, toolCallId?: string) =>
  `[tools] ${toolName} failed${toolCallId ? ` (call ${toolCallId})` : ""}`;

function withErrorIdentity(text: string, error: unknown): string {
  const identity = [readErrorName(error), extractErrorCode(error)].filter(
    (part): part is string => Boolean(part) && part !== "Error" && !text.includes(String(part)),
  );
  return identity.length > 0 ? `${identity.join(" ")}: ${text}` : text;
}

export function shortenLoggedToolError(params: {
  toolName: string;
  toolCallId?: string;
  text: string;
  error?: unknown;
  maxChars?: number;
}): string {
  if (!isOversizedToolErrorText(params.text, params.maxChars)) {
    return params.text;
  }
  return shortenToolErrorText(
    withErrorIdentity(params.text, params.error),
    `Full error is in the OpenClaw log: "${toolFailureLabel(params.toolName, params.toolCallId)}".`,
    params.maxChars,
  );
}

export function presentToolError(params: {
  toolName: string;
  toolCallId?: string;
  text: string;
  error?: unknown;
}): string {
  if (isOversizedToolErrorText(params.text)) {
    logError(
      `${toolFailureLabel(params.toolName, params.toolCallId)}: ${withErrorIdentity(params.text, params.error)}`,
    );
  }
  return shortenLoggedToolError(params);
}

export function presentToolErrorPayload(payload: unknown): unknown {
  if (!isRecord(payload) || payload.status !== "error") {
    return payload;
  }
  const { error } = payload;
  const toolName = typeof payload.tool === "string" ? payload.tool : "tool";
  if (typeof error === "string") {
    const text = presentToolError({ toolName, text: error });
    return text === error ? payload : { ...payload, error: text };
  }
  const encoded = isRecord(error) ? JSON.stringify(error) : undefined;
  if (!encoded || encoded.length <= MAX_TOOL_ERROR_TEXT_CHARS) {
    return payload;
  }
  const plain: unknown = JSON.parse(encoded);
  if (!isRecord(plain)) {
    return payload;
  }
  logError(`${toolFailureLabel(toolName)}: ${encoded}`);
  const texts = Object.values(plain).filter((value) => typeof value === "string");
  const maxChars = Math.floor(MAX_TOOL_ERROR_TEXT_CHARS / Math.max(1, texts.length));
  return {
    ...payload,
    error: Object.fromEntries(
      Object.entries(plain).map(([key, value]) => [
        key,
        typeof value === "string"
          ? shortenLoggedToolError({ toolName, text: value, maxChars })
          : value,
      ]),
    ),
  };
}
