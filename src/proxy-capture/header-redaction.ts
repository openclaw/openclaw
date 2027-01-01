import { isHeadersLike, type HeadersLike } from "../infra/fetch-headers.js";
import {
  collectPrefixedSecretValues,
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
  MIN_EMBEDDED_MATCH_LENGTH,
} from "../infra/request-header-secrets.js";
import { redactRegisteredSecretValues } from "../logging/secret-redaction-registry.js";
import { isLikelySensitiveModelProviderHeaderName } from "../secrets/model-provider-header-policy.js";

export const REDACTED_CAPTURE_HEADER_VALUE = "[REDACTED]";

type CaptureHeaders = HeadersLike | Record<string, string | string[] | undefined> | undefined;
export type CaptureHeaderValueRedactor = ReturnType<typeof createExactSecretValueRedactor>;

export function redactCaptureText(
  value: string,
  redactHeaderValues?: CaptureHeaderValueRedactor,
  truncated = false,
): string {
  const registered = redactRegisteredSecretValues(value, () => REDACTED_CAPTURE_HEADER_VALUE);
  return redactHeaderValues ? redactHeaderValues(registered, truncated) : registered;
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
  redactHeaderValues?: CaptureHeaderValueRedactor,
) {
  const redacted = new Map<string, string>();
  let contentType: string | undefined;
  for (const [name, value] of entries) {
    const normalized = name.trim().toLowerCase();
    const capturedName = redactCaptureText(name, redactHeaderValues);
    const capturedValue = isSensitive(normalized)
      ? REDACTED_CAPTURE_HEADER_VALUE
      : redactCaptureText(
          Array.isArray(value) ? value.join(", ") : (value ?? ""),
          redactHeaderValues,
        );
    const previous = redacted.get(capturedName);
    redacted.set(
      capturedName,
      previous === undefined ? capturedValue : `${previous}, ${capturedValue}`,
    );
    if (normalized === "content-type") {
      contentType = capturedValue;
    }
  }
  return { headers: Object.fromEntries(redacted), contentType };
}

export function redactedCaptureHeaders(
  headers: CaptureHeaders,
  redactHeaderValues?: CaptureHeaderValueRedactor,
) {
  return (
    headers &&
    redactHeaderEntries(
      captureHeaderEntries(headers),
      isSensitiveCaptureHeaderName,
      redactHeaderValues,
    ).headers
  );
}

export function prepareCaptureRequestHeaders(
  headers: CaptureHeaders,
  additionalSensitiveNames?: Iterable<string>,
) {
  if (!headers) {
    return { headers: undefined, contentType: undefined, redactHeaderValues: undefined };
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
  const values = [
    ...collectRequestHeaderSecretValues(sensitiveHeaders, { includeCookieComponents: true }).filter(
      (value) => value.length >= MIN_EMBEDDED_MATCH_LENGTH,
    ),
    ...collectPrefixedSecretValues(entries.flatMap(([, value]) => value ?? [])),
  ];
  const redactHeaderValues = values.length ? createExactSecretValueRedactor(values) : undefined;
  return {
    ...redactHeaderEntries(entries, (name) => sensitiveNames.has(name), redactHeaderValues),
    redactHeaderValues,
  };
}
