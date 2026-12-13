import { readResponseTextPrefix } from "../infra/http-body.js";
import {
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import { redactToolPayloadText } from "../logging/redact.js";

export function redactProviderResponseErrorText(
  text: string,
  headers: HeadersInit,
  options?: { sourceTruncated?: boolean; streamed?: boolean },
): string {
  const credentials = collectRequestHeaderSecretValues(headers);
  const values = new Set(credentials);
  if (options?.streamed) {
    for (const credential of credentials) {
      const base64 = Buffer.from(credential).toString("base64");
      for (const encoded of [base64, base64.replaceAll("+", "-").replaceAll("/", "_")]) {
        values.add(encoded);
        values.add(encoded.replace(/[=]+$/u, ""));
      }
      // Keep short, coincidental matches readable in complete diagnostics. For a
      // substantial preview, mask every matching character, not just its first 12.
      const prefix = credential.slice(0, 12);
      if (prefix.length < 12) {
        continue;
      }
      let start = text.indexOf(prefix);
      while (start !== -1) {
        let length = prefix.length;
        while (length < credential.length && text[start + length] === credential[length]) {
          length++;
        }
        values.add(credential.slice(0, length));
        start = text.indexOf(prefix, start + length);
      }
    }
  }
  const exactRedacted = createExactSecretValueRedactor(
    [...values],
    options?.streamed ? credentials : undefined,
  )(text, options?.sourceTruncated === true);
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
