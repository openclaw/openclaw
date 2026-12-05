import { readResponseTextPrefix } from "../infra/http-body.js";
import {
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import { redactToolPayloadText } from "../logging/redact.js";

export function redactProviderResponseErrorText(
  text: string,
  headers: HeadersInit,
  options?: { sourceTruncated?: boolean },
): string {
  const exactRedacted = createExactSecretValueRedactor(collectRequestHeaderSecretValues(headers))(
    text,
    options?.sourceTruncated === true,
  );
  return redactToolPayloadText(exactRedacted);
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
