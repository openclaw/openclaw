import { formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { formatCodexUsageLimitErrorMessage } from "./rate-limits.js";
export function formatCodexErrorMessage(
  params: JsonObject,
  rateLimits: JsonValue | undefined,
): Error {
  const error = isJsonObject(params.error) ? params.error : undefined;
  const message =
    formatCodexUsageLimitErrorMessage({
      message: error ? readString(error, "message") : undefined,
      codexErrorInfo: error?.codexErrorInfo,
      rateLimits,
    }) ??
    (error ? (readString(error, "message") ?? readString(error, "error")) : undefined) ??
    readString(params, "message") ??
    "Codex /btw side thread failed.";
  return new Error(formatErrorMessage(message));
}
