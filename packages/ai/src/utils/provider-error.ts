import { UNSUPPORTED_SERVICE_TIER_ERROR_CODE } from "@openclaw/llm-core/types";
import { asOptionalRecord, stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveProviderErrorRetrySeconds } from "../internal/retry-after.js";
import { projectDiagnosticValue, redactDiagnosticText } from "./credential-redaction.js";

const MAX_ERROR_BODY_LENGTH = 4000;

export const LOCAL_SERVICE_ERROR_CODE = "local_service_failed";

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

function readCauseField(error: Record<string, unknown>, field: string): string | undefined {
  const seen = new Set<Record<string, unknown>>();
  let lastMessage: string | undefined;
  for (
    let cause = asOptionalRecord(error.cause);
    cause && seen.size < 8 && !seen.has(cause);
    cause = asOptionalRecord(cause.cause)
  ) {
    seen.add(cause);
    const value = readProviderErrorField(cause, field);
    if (value) {
      if (field !== "message") {
        return value;
      }
      lastMessage = value;
    }
  }
  return lastMessage;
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

function readProviderRequestId(error: unknown): string | undefined {
  try {
    if (!error || typeof error !== "object") {
      return undefined;
    }
    const own = (key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
    let value = own("requestID") ?? own("request_id") ?? own("requestId");
    if (value === undefined) {
      const headers = own("headers");
      try {
        value =
          Headers.prototype.get.call(headers, "x-request-id") ??
          Headers.prototype.get.call(headers, "request-id");
      } catch {
        const record = asOptionalRecord(headers);
        value =
          record &&
          (Object.getOwnPropertyDescriptor(record, "x-request-id")?.value ??
            Object.getOwnPropertyDescriptor(record, "request-id")?.value);
      }
    }
    if (typeof value !== "string" || !readTransportDiagnosticLabel(value)) {
      return undefined;
    }
    const diagnostic = projectDiagnosticValue(value);
    const redacted = providerErrorRedactor?.(diagnostic) ?? diagnostic;
    return typeof redacted === "string" &&
      redacted === value &&
      readTransportDiagnosticLabel(redacted)
      ? redacted
      : undefined;
  } catch {
    return undefined;
  }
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
  const body = stringifyField(bodyValue);
  const originalMessage =
    (typeof snapshot === "string" ? snapshot : undefined) ??
    readProviderErrorField(error, "message") ??
    readProviderErrorField(nestedError, "message");
  const genericMessage = originalMessage === `${status} status code (no body)`;
  const causeMessage = error ? readCauseField(error, "message") : undefined;
  let errorMessage =
    status !== undefined && body && (!originalMessage || genericMessage)
      ? `${status}: ${body}`
      : status !== undefined && status >= 400 && !body && (!originalMessage || genericMessage)
        ? `${status}: empty error response body`
        : (originalMessage ??
          body ??
          stringifyField(snapshot, MAX_ERROR_BODY_LENGTH) ??
          "Unknown provider error");
  if (status !== undefined && originalMessage && !originalMessage.startsWith(String(status))) {
    errorMessage = `${status}: ${errorMessage}`;
  }
  if (
    causeMessage &&
    !body &&
    /^(?:Connection error\.?|fetch failed)$/iu.test(originalMessage ?? "") &&
    !errorMessage.includes(causeMessage)
  ) {
    errorMessage = `${errorMessage.replace(/[.:]+$/u, "")}: ${causeMessage}`;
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
    (error ? readCauseField(error, "code") : undefined) ??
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

export function projectProviderError(
  error: unknown,
  signal?: AbortSignal,
): ProviderErrorProjection {
  try {
    const retryAfterSeconds = resolveProviderErrorRetrySeconds(error);
    const requestId = readProviderRequestId(error);
    let localSnapshot = projectDiagnosticValue(error);
    let localErrorCode: string | undefined;
    for (
      let cause = asOptionalRecord(localSnapshot);
      cause;
      cause = asOptionalRecord(cause.cause)
    ) {
      if (cause.code === Symbol.for(LOCAL_SERVICE_ERROR_CODE)) {
        localSnapshot = cause.message;
        localErrorCode = LOCAL_SERVICE_ERROR_CODE;
        break;
      }
      if (cause.code === Symbol.for(UNSUPPORTED_SERVICE_TIER_ERROR_CODE)) {
        localSnapshot = cause.message;
        localErrorCode = UNSUPPORTED_SERVICE_TIER_ERROR_CODE;
        break;
      }
    }
    let snapshot = localSnapshot;
    try {
      snapshot = providerErrorRedactor?.(localSnapshot) ?? localSnapshot;
    } catch {}
    const projection = buildProjection(snapshot, signal);
    if (localErrorCode) {
      projection.errorCode = localErrorCode;
    } else if (
      projection.errorCode === LOCAL_SERVICE_ERROR_CODE ||
      projection.errorCode === UNSUPPORTED_SERVICE_TIER_ERROR_CODE
    ) {
      projection.errorCode = "provider_error";
    }
    const suffixes: string[] = [];
    if (retryAfterSeconds !== undefined) {
      const retryAfterMs = Math.ceil(retryAfterSeconds * 1000);
      if (Number.isSafeInteger(retryAfterMs)) {
        projection.retryAfterMs = retryAfterMs;
      } else {
        projection.retryAfterMs = null;
      }
      suffixes.push(`; Retry-After: ${retryAfterSeconds} seconds`);
    }
    if (requestId) {
      const structured = /^(\d{3}:?\s*)?(\{[\s\S]*\})$/u.exec(projection.errorMessage);
      const body = structured?.[2] ? safeParseJsonRecord(structured[2]) : undefined;
      if (structured && body) {
        const metadata = {
          request_id: requestId,
          ...(retryAfterSeconds !== undefined
            ? {
                retry_after: Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : "Infinity",
              }
            : {}),
        };
        let message = `${structured[1] ?? ""}${stableStringify({ ...body, ...metadata })}`;
        if (message.length > 4096 && retryAfterSeconds !== undefined) {
          const detail = asOptionalRecord(body.error);
          const field = (key: string, limit: number, fallback?: string) => {
            const value =
              readProviderErrorField(detail, key) ?? readProviderErrorField(body, key) ?? fallback;
            return value === undefined ? undefined : truncateUtf16Safe(value, limit);
          };
          const code = field("code", 128, projection.errorCode);
          const type = field("type", 128, projection.errorType);
          message = `${structured[1] ?? ""}${stableStringify({
            error: {
              ...(code === undefined ? {} : { code }),
              ...(type === undefined ? {} : { type }),
              message: field(
                "message",
                256,
                typeof body.error === "string"
                  ? body.error
                  : "Provider returned a structured error without a readable message.",
              ),
            },
            ...metadata,
          })}`;
        }
        if (message.length <= 4096) {
          projection.errorMessage = message;
        }
        return projection;
      }
      suffixes.push(`; request ID: ${requestId}`);
    }
    if (suffixes.length) {
      const suffix = suffixes.join("");
      projection.errorMessage = `${truncateUtf16Safe(projection.errorMessage, 4096 - suffix.length)}${suffix}`;
    }
    return projection;
  } catch {
    return {
      stopReason: signal?.aborted ? "aborted" : "error",
      errorMessage: "Unknown provider error",
    };
  }
}
