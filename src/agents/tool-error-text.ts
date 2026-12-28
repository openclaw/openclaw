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
}): string {
  if (!isOversizedToolErrorText(params.text)) {
    return params.text;
  }
  return shortenToolErrorText(
    withErrorIdentity(params.text, params.error),
    `Full error is in the OpenClaw log: "${toolFailureLabel(params.toolName, params.toolCallId)}".`,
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
  const fields = isRecord(plain) ? plain : {};
  const identity = Object.entries(fields).filter(
    ([key, value]) =>
      ["code", "name", "status", "type"].includes(key) &&
      (typeof value === "number" || (typeof value === "string" && value.length <= 100)),
  );
  logError(`${toolFailureLabel(toolName)}: ${encoded}`);
  const text = typeof fields.message === "string" ? fields.message : encoded;
  const note = `Full error is in the OpenClaw log: "${toolFailureLabel(toolName)}".`;
  return {
    ...payload,
    error: {
      ...Object.fromEntries(identity),
      message: shortenToolErrorText(text, note, encoded.length),
    },
  };
}
