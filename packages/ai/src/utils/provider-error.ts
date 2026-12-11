import { asOptionalRecord, stableStringify } from "@openclaw/normalization-core";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveProviderErrorRetrySeconds } from "../internal/retry-after.js";
import { projectDiagnosticValue, redactDiagnosticText } from "./credential-redaction.js";

const MAX_ERROR_BODY_LENGTH = 4000;

/** Host-owned local process failure, not a retryable connection to a remote provider. */
export const LOCAL_SERVICE_ERROR_CODE = "local_service_failed";

/** Diagnostics accept provider classification labels, not arbitrary error prose or objects. */
export function readTransportDiagnosticLabel(value: unknown): string | number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

export type ProviderErrorProjection = {
  stopReason: "aborted" | "error";
  errorMessage: string;
  errorCode?: string;
  errorType?: string;
  errorBody?: string;
  retryAfterMs?: number | null;
};

export type ProviderErrorRedactor = (value: unknown) => unknown;
let providerErrorRedactor: ProviderErrorRedactor | undefined;
export function configureProviderErrorRedactor(redactor: ProviderErrorRedactor | undefined) {
  const previous = providerErrorRedactor;
  providerErrorRedactor = redactor;
  return previous;
}

function readProviderErrorField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? normalizeStringifiedOptionalString(value)
    : undefined;
}

function readCauseCode(error: Record<string, unknown>): string | undefined {
  const seen = new Set<Record<string, unknown>>();
  for (
    let cause = asOptionalRecord(error.cause);
    cause && seen.size < 8 && !seen.has(cause);
    cause = asOptionalRecord(cause.cause)
  ) {
    seen.add(cause);
    const code = readProviderErrorField(cause, "code");
    if (code) {
      return code;
    }
  }
  return undefined;
}

function truncateField(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${truncateUtf16Safe(text, maxLength)}... [truncated]`;
}

function stringifyField(value: unknown, maxLength?: number): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = redactDiagnosticText(
    (typeof value === "string" ? value : stableStringify(value)).trim(),
  );
  if (!text) {
    return undefined;
  }
  return maxLength === undefined ? text : truncateField(text, maxLength);
}

function buildProjection(snapshot: unknown, signal?: AbortSignal): ProviderErrorProjection {
  const error = asOptionalRecord(snapshot);
  const response = asOptionalRecord(error?.response);
  const nestedError =
    asOptionalRecord(error?.error) ??
    asOptionalRecord(response?.error) ??
    asOptionalRecord(asOptionalRecord(error?.payload)?.error);
  const status = [error?.status, error?.statusCode, response?.status, response?.statusCode].find(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  const bodyValue =
    error?.errorBody ?? error?.body ?? response?.body ?? response?.data ?? nestedError;
  // Redact complete structured data before clipping its message/body projections.
  const body = stringifyField(bodyValue);
  const originalMessage =
    (typeof snapshot === "string" ? snapshot : undefined) ??
    readProviderErrorField(error, "message") ??
    readProviderErrorField(nestedError, "message");
  const genericMessage = originalMessage === `${status} status code (no body)`;
  let errorMessage =
    status !== undefined && body && (!originalMessage || genericMessage)
      ? `${status}: ${body}`
      : (originalMessage ??
        body ??
        stringifyField(snapshot, MAX_ERROR_BODY_LENGTH) ??
        "Unknown provider error");
  if (status !== undefined && originalMessage && !originalMessage.startsWith(String(status))) {
    errorMessage = `${status}: ${errorMessage}`;
  }
  const metadata = asOptionalRecord(nestedError?.metadata);
  const rawMetadata = stringifyField(metadata?.raw, MAX_ERROR_BODY_LENGTH);
  if (rawMetadata && !errorMessage.includes(rawMetadata)) {
    errorMessage += `\n${rawMetadata}`;
  }
  const errorCode =
    readProviderErrorField(error, "errorCode") ??
    readProviderErrorField(error, "code") ??
    readProviderErrorField(nestedError, "code") ??
    (error ? readCauseCode(error) : undefined) ??
    (status === undefined ? undefined : String(status));
  const errorType =
    readProviderErrorField(error, "errorType") ??
    readProviderErrorField(error, "type") ??
    readProviderErrorField(nestedError, "type");
  return {
    stopReason: signal?.aborted ? "aborted" : "error",
    errorMessage: stringifyField(errorMessage, 4096) ?? "Unknown provider error",
    ...(errorCode ? { errorCode: truncateUtf16Safe(errorCode, 256) } : {}),
    ...(errorType ? { errorType: truncateUtf16Safe(errorType, 256) } : {}),
    ...(body ? { errorBody: truncateField(body, 500) } : {}),
  };
}

/** Stable display form shared by raw ChatGPT errors and bounded provider projections. */
export function providerRetryAfterSuffix(seconds: number): string {
  return `; Retry-After: ${seconds} seconds`;
}

/** Projects one hostile provider throw into final, bounded assistant terminal fields. */
export function projectProviderError(
  error: unknown,
  signal?: AbortSignal,
): ProviderErrorProjection {
  try {
    // Diagnostic projection intentionally discards non-display response headers.
    // Capture only the safe timing scalar before that lossy boundary, including
    // RetryInfo that body truncation would cut off.
    const retryAfterSeconds = resolveProviderErrorRetrySeconds(error);
    let localSnapshot = projectDiagnosticValue(error);
    // SDKs can wrap a host fetch in a generic connection error. The bounded
    // snapshot has no cycles or getters; JSON from a provider cannot carry a Symbol.
    let localServiceFailure = false;
    for (
      let cause = asOptionalRecord(localSnapshot);
      cause;
      cause = asOptionalRecord(cause.cause)
    ) {
      if (cause.code === Symbol.for(LOCAL_SERVICE_ERROR_CODE)) {
        localSnapshot = cause.message;
        localServiceFailure = true;
        break;
      }
    }
    let snapshot = localSnapshot;
    try {
      snapshot = providerErrorRedactor?.(localSnapshot) ?? localSnapshot;
    } catch {
      // Package projection is independently safe when embedding-host strengthening fails.
    }
    const projection = buildProjection(snapshot, signal);
    if (localServiceFailure) {
      projection.errorCode = LOCAL_SERVICE_ERROR_CODE;
    } else if (projection.errorCode === LOCAL_SERVICE_ERROR_CODE) {
      projection.errorCode = "provider_error";
    }
    if (retryAfterSeconds !== undefined) {
      const retryAfterMs = Math.ceil(retryAfterSeconds * 1000);
      if (Number.isSafeInteger(retryAfterMs)) {
        projection.retryAfterMs = retryAfterMs;
      } else {
        // JSON cannot carry Infinity; null preserves the non-retryable timing floor.
        projection.retryAfterMs = null;
      }
      const suffix = providerRetryAfterSuffix(retryAfterSeconds);
      // A ChatGPT HTTP error already appended its header at receipt. An HTTP-date's
      // remaining duration may have changed since then; replace, rather than repeat, it.
      const message =
        asOptionalRecord(snapshot)?.name === "CodexApiError"
          ? projection.errorMessage.replace(
              /; Retry-After: (?:Infinity|\d+(?:\.\d+)?(?:e[+-]?\d+)?) seconds$/u,
              "",
            )
          : projection.errorMessage;
      projection.errorMessage = truncateUtf16Safe(message, 4096 - suffix.length) + suffix;
    }
    return projection;
  } catch {
    return {
      stopReason: signal?.aborted ? "aborted" : "error",
      errorMessage: "Unknown provider error",
    };
  }
}
