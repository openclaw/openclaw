// Fetch capture and the standalone proxy share the same per-exchange redaction policy.
import { isHeadersLike, type HeadersLike } from "../infra/fetch-headers.js";
import {
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import {
  MIN_SECRET_VALUE_LENGTH,
  redactRegisteredSecretValues,
} from "../logging/secret-redaction-registry.js";
import { isLikelySensitiveModelProviderHeaderName } from "../secrets/model-provider-header-policy.js";

export const REDACTED_CAPTURE_HEADER_VALUE = "[REDACTED]";

type CaptureHeaders = HeadersLike | Record<string, string | string[] | undefined> | undefined;
export type CaptureShortValueRedactor = ReturnType<typeof createExactSecretValueRedactor>;

export function redactCaptureText(
  value: string,
  redactShort?: CaptureShortValueRedactor,
  truncated = false,
): string {
  const registered = redactRegisteredSecretValues(value, () => REDACTED_CAPTURE_HEADER_VALUE);
  return redactShort ? redactShort(registered, truncated) : registered;
}

function isSensitiveCaptureHeaderName(normalized: string): boolean {
  return (
    isLikelySensitiveModelProviderHeaderName(normalized) ||
    normalized === "cookie" ||
    normalized === "set-cookie" ||
    normalized.includes("session")
  );
}

function captureHeaderEntries(headers: NonNullable<CaptureHeaders>) {
  return isHeadersLike(headers) ? Array.from(headers.entries()) : Object.entries(headers);
}

function redactHeaderEntries(
  entries: ReturnType<typeof captureHeaderEntries>,
  isSensitive: (normalizedName: string) => boolean,
  redactShort?: CaptureShortValueRedactor,
) {
  const redacted: Record<string, string> = {};
  let contentType: string | undefined;
  for (const [name, value] of entries) {
    const normalized = name.trim().toLowerCase();
    redacted[name] = isSensitive(normalized)
      ? REDACTED_CAPTURE_HEADER_VALUE
      : redactCaptureText(Array.isArray(value) ? value.join(", ") : (value ?? ""), redactShort);
    if (normalized === "content-type") {
      contentType = redacted[name];
    }
  }
  return { headers: redacted, contentType };
}

export function redactedCaptureHeaders(
  headers: CaptureHeaders,
  redactShort?: CaptureShortValueRedactor,
) {
  return (
    headers &&
    redactHeaderEntries(captureHeaderEntries(headers), isSensitiveCaptureHeaderName, redactShort)
      .headers
  );
}

export function prepareCaptureRequestHeaders(
  headers: CaptureHeaders,
  additionalSensitiveNames?: Iterable<string>,
) {
  if (!headers) {
    return { headers: undefined, contentType: undefined, redactShort: undefined };
  }
  const entries = captureHeaderEntries(headers);
  const sensitiveNames = new Set(
    [...(additionalSensitiveNames ?? [])].map((name) => name.trim().toLowerCase()),
  );
  const sensitiveHeaders: [string, string][] = [];
  for (const [name, value] of entries) {
    const normalized = name.trim().toLowerCase();
    if (!sensitiveNames.has(normalized) && !isSensitiveCaptureHeaderName(normalized)) {
      continue;
    }
    sensitiveNames.add(normalized);
    if (value !== undefined) {
      for (const item of Array.isArray(value) ? value : [value]) {
        sensitiveHeaders.push([name, item]);
      }
    }
  }
  // A short credential can also be an ordinary word. Match it only in this exchange.
  const shortValues = collectRequestHeaderSecretValues(sensitiveHeaders).filter(
    (value) => value.length > 0 && value.length < MIN_SECRET_VALUE_LENGTH,
  );
  const redactShort = shortValues.length ? createExactSecretValueRedactor(shortValues) : undefined;
  return {
    ...redactHeaderEntries(entries, (name) => sensitiveNames.has(name), redactShort),
    redactShort,
  };
}
