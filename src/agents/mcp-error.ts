import {
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatErrorMessage } from "../infra/errors.js";
import { redactToolPayloadText } from "../logging/redact.js";

/** SDK deadlines use local string codes; remote numeric errors remain protocol failures. */
export function isMcpRequestTimeoutError(error: unknown): boolean {
  return isRecord(error) && error.code === SdkErrorCode.RequestTimeout;
}

export function isMcpMethodNotFoundError(error: unknown): boolean {
  if (isRecord(error) && error.code === ProtocolErrorCode.MethodNotFound) {
    return true;
  }
  const message = String(error);
  return message.includes("-32601") || /\b(?:method not found|unknown method)\b/i.test(message);
}

/** A SEP-2243 parameter header can change with the tool's input schema. */
export function isMcpToolParameterHeaderMismatch(error: unknown): boolean {
  if (!(error instanceof ProtocolError) || error.code !== -32020 || !isRecord(error.data)) {
    return false;
  }
  const mismatch = error.data.mismatch;
  return (
    isRecord(mismatch) &&
    typeof mismatch.header === "string" &&
    /^mcp-param-/i.test(mismatch.header)
  );
}

/** The server requested client input that an ordinary modern session does not supply. */
export class McpSessionInputRefusalError extends SdkError {
  constructor(inputMethod: string) {
    super(
      SdkErrorCode.UnsupportedResultType,
      "The MCP server requested client input. OpenClaw declined the request.",
      {
        resultType: "input_required",
        inputMethod,
      },
    );
  }
}

/** Redacts MCP diagnostics, including response bodies the SDK includes in thrown errors. */
export function redactMcpDiagnosticError(error: unknown): string {
  const status = error instanceof SdkHttpError ? error.status : undefined;
  const message =
    status === 401
      ? "authentication refused (401); check this MCP server's credentials or sign in again"
      : formatErrorMessage(error).replace(
          /(Error POSTing to endpoint(?: \(HTTP \d+\))?:)[\s\S]*/,
          status === undefined
            ? "$1 [redacted response body]"
            : `Error POSTing to endpoint (HTTP ${status}): [redacted response body]`,
        );
  return redactToolPayloadText(redactSensitiveUrlLikeString(message));
}
