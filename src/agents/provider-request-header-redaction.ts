import { readResponseTextPrefix } from "../infra/http-body.js";
import { createProviderResponseErrorTextRedactor } from "./provider-response-error-redaction.js";

export function redactProviderResponseErrorText(
  text: string,
  headers: HeadersInit,
  options?: { sourceTruncated?: boolean; streamed?: boolean },
): string {
  return createProviderResponseErrorTextRedactor()(text, headers, options);
}

export async function readProviderResponseErrorText(
  response: Response,
  limitBytes: number,
  headers: HeadersInit,
  signal?: AbortSignal,
): Promise<string> {
  const result = await readResponseTextPrefix(response, limitBytes, {
    signal,
    chunkTimeoutMs: 10_000,
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`error body read stalled for ${chunkTimeoutMs}ms`),
  });
  return redactProviderResponseErrorText(result.text, headers, {
    sourceTruncated: result.truncated,
  });
}
