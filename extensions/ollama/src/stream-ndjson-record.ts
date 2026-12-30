import { parseJsonPreservingUnsafeIntegers } from "openclaw/plugin-sdk/json-unsafe-integers";
import { redactProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE } from "openclaw/plugin-sdk/provider-stream-shared";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OllamaChatResponse } from "./stream-ndjson-types.js";

export function parseOllamaNdjsonRecord(
  value: string,
  requestHeaders: HeadersInit,
  redactErrorText: typeof redactProviderResponseErrorText = redactProviderResponseErrorText,
): OllamaChatResponse {
  let parsed: unknown;
  try {
    parsed = parseJsonPreservingUnsafeIntegers(value);
  } catch {
    throw new Error(MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE);
  }
  if (!isRecord(parsed)) {
    throw new Error(MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE);
  }
  if (typeof parsed.error === "string") {
    const redact = (text: string) => redactErrorText(text, requestHeaders, { streamed: true });
    const detail = redact(parsed.error);
    const status =
      typeof parsed.status === "number" && Number.isFinite(parsed.status)
        ? parsed.status
        : undefined;
    throw Object.assign(new Error(status === undefined ? detail : `${status}: ${detail}`), {
      ...(status === undefined ? {} : { status }),
      body: redact(JSON.stringify(parsed)),
    });
  }
  if (!isRecord(parsed.message) || typeof parsed.done !== "boolean") {
    throw new Error(MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE);
  }
  // SAFETY: Required Ollama chat-record fields are validated above; optional fields remain inert.
  return parsed as OllamaChatResponse;
}
