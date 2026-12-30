import {
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import { redactToolPayloadText } from "../logging/redact.js";

type ProviderResponseErrorTextRedactor = (
  text: string,
  headers: HeadersInit,
  options?: { sourceTruncated?: boolean; streamed?: boolean },
) => string;

export function createProviderResponseErrorTextRedactor(
  additionalCredentials: readonly string[] = [],
): ProviderResponseErrorTextRedactor {
  return (text, headers, options) => {
    const credentials = [...collectRequestHeaderSecretValues(headers), ...additionalCredentials];
    const values = new Set(credentials);
    if (options?.streamed) {
      for (const credential of credentials) {
        const base64 = Buffer.from(credential).toString("base64");
        for (const encoded of [base64, base64.replaceAll("+", "-").replaceAll("/", "_")]) {
          values.add(encoded);
          values.add(encoded.replace(/[=]+$/u, ""));
        }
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
  };
}
