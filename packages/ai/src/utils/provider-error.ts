import { asOptionalRecord, stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveProviderErrorRetrySeconds } from "../internal/retry-after.js";
import {
  isRedactedDiagnosticJson,
  projectDiagnosticValue,
  redactDiagnosticText,
} from "./credential-redaction.js";
import {
  apiErrorInfo,
  captureApiRejection,
  rejectionStatus,
  recordProviderMessageVerdict,
  replayedProviderFailure,
  rememberProviderFailure,
} from "./provider-failure.js";

const MAX_ERROR_BODY_LENGTH = 4000;

export const LOCAL_SERVICE_ERROR_CODE = "local_service_failed";
export const LOCAL_LOOPBACK_CONNECTION_REFUSED_DIAGNOSTIC = "local_loopback_connection_refused";
const LOCAL_LOOPBACK_CONNECTION_REFUSED_MARK = Symbol.for(
  "openclaw.local_loopback_connection_refused",
);
const MAX_ERROR_GRAPH_NODES = 16;

export function markLocalLoopbackConnectionRefused(error: Error): Error {
  Object.defineProperty(error, LOCAL_LOOPBACK_CONNECTION_REFUSED_MARK, {
    value: true,
    configurable: true,
  });
  return error;
}

export function hasLocalLoopbackConnectionRefusedMark(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0 && seen.size < MAX_ERROR_GRAPH_NODES) {
    const current = pending.pop();
    if (current == null || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (Reflect.get(current, LOCAL_LOOPBACK_CONNECTION_REFUSED_MARK) === true) {
      return true;
    }
    const record = asOptionalRecord(current);
    if (!record) {
      continue;
    }
    pending.push(record.cause, record.reason, record.original, record.error);
    if (Array.isArray(record.errors)) {
      pending.push(...record.errors);
    }
  }
  return false;
}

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

export type ProviderMessageClassifier = (signal: {
  message: string;
  codes: readonly string[];
}) => object | undefined;
let providerMessageClassifier: ProviderMessageClassifier | undefined;
export function configureProviderMessageClassifier(
  classifier: ProviderMessageClassifier | undefined,
) {
  const previous = providerMessageClassifier;
  providerMessageClassifier = classifier;
  return previous;
}

const ERROR_CONTAINER_KEYS = new Set([
  "body",
  "cause",
  "data",
  "error",
  "errorBody",
  "payload",
  "response",
]);
const REQUEST_ID_KEYS = new Set([
  "requestID",
  "requestId",
  "request_id",
  "responseId",
  "response_id",
]);

// Runtimes put their own fields, such as the source position, on every Error.
const RUNTIME_ERROR_KEYS = new Set(Reflect.ownKeys(new Error()));

// Accept an error only if its message is all it says about the failure. Any
// field not known to be neutral could name another cause, so it rejects.
function readMessageOnlyErrorCodes(error: unknown, message: string): string[] | undefined {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (typeof value === "string") {
      return value.trim() === message;
    }
    const record = asOptionalRecord(value);
    if (!record || seen.has(record) || seen.size >= 8) {
      return false;
    }
    seen.add(record);
    const prototype: unknown = Object.getPrototypeOf(record);
    if (prototype !== null && prototype !== Object.prototype && prototype !== Error.prototype) {
      return false;
    }
    return Reflect.ownKeys(record).every((key) => {
      if (record instanceof Error && RUNTIME_ERROR_KEYS.has(key)) {
        return true;
      }
      if (typeof key === "symbol") {
        return false;
      }
      const field = record[key];
      if (field === undefined || field === null) {
        return true;
      }
      if (ERROR_CONTAINER_KEYS.has(key)) {
        return visit(field);
      }
      if (key === "message") {
        return typeof field === "string" && field.trim() === message;
      }
      if (key === "type" || key === "errorType") {
        return field === "api_error" || field === "error";
      }
      if (key === "code" || key === "errorCode") {
        const code = readProviderErrorField(record, key);
        return code !== undefined && codes.push(code) > 0;
      }
      return REQUEST_ID_KEYS.has(key) && typeof field === "string";
    });
  };
  return visit(error) ? codes : undefined;
}

// Redaction can replace a whole message that only resembles JSON, along with
// the words that name the cause. The host then reads it with just credentials
// and media removed, and keeps a verdict instead of the text.
function classifyRedactedMessage(error: unknown, projection: ProviderErrorProjection) {
  if (
    !providerMessageClassifier ||
    projection.stopReason !== "error" ||
    !isRedactedDiagnosticJson(projection.errorMessage)
  ) {
    return undefined;
  }
  try {
    const record = asOptionalRecord(error);
    const original = (
      typeof error === "string"
        ? error
        : (readProviderErrorField(record, "message") ??
          readProviderErrorField(asOptionalRecord(record?.error), "message"))
    )?.trim();
    if (!original || original.length > 4096 || original.includes("{")) {
      return undefined;
    }
    const codes = readMessageOnlyErrorCodes(error, original);
    const scrubbed = projectDiagnosticValue(original, { unbounded: true });
    const message = providerErrorRedactor?.(scrubbed) ?? scrubbed;
    return codes && typeof message === "string"
      ? providerMessageClassifier({ message, codes })
      : undefined;
  } catch {
    return undefined;
  }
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

function isGenericTransportCode(code: string | undefined): boolean {
  return !code || /^(?:40[13]|ERR_BAD_REQUEST|ERR_BAD_RESPONSE)$/.test(code);
}

function specificDiagnosticCode(record?: Record<string, unknown>) {
  const status = record?.status ?? record?.statusCode;
  if (typeof status === "number" && status !== 401 && status !== 403) {
    return Number.isInteger(status) && status >= 400 && status < 600 ? status : "provider_error";
  }
  const code = readProviderErrorField(record, "code");
  if (!isGenericTransportCode(code)) {
    return code;
  }
  const nested = readProviderErrorField(asOptionalRecord(record?.error), "code");
  return isGenericTransportCode(nested) ? undefined : nested;
}

function readGatewayMessage(message?: string) {
  if (!message?.endsWith("}")) {
    return undefined;
  }
  const start = message.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  const prefix = message.slice(0, start).trim();
  if (
    prefix &&
    !/^(?:(?:HTTP )?40[13]|(?:[a-z][\w-]* ){0,2}API error (?:(?:HTTP )?40[13]|\(40[13]\))):?$/i.test(
      prefix,
    )
  ) {
    return undefined;
  }
  return safeParseJsonRecord(message.slice(start));
}

function readCauseCode(error: Record<string, unknown>, specificOnly = false): string | undefined {
  const seen = new Set<Record<string, unknown>>();
  for (
    let cause = asOptionalRecord(error.cause);
    cause && seen.size < 8 && !seen.has(cause);
    cause = asOptionalRecord(cause.cause)
  ) {
    seen.add(cause);
    const code = readProviderErrorField(cause, "code");
    if (code && (!specificOnly || !isGenericTransportCode(code))) {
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

function buildProjection(snapshot: unknown, signal?: AbortSignal) {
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
  // The SDK message identifies the failing request. A routing note appended
  // for display must neither break that match nor supply a retry offer.
  const providerMessage = errorMessage;
  const metadata = asOptionalRecord(nestedError?.metadata);
  const rawMetadata = stringifyField(metadata?.raw, MAX_ERROR_BODY_LENGTH);
  if (rawMetadata && !errorMessage.includes(rawMetadata)) {
    errorMessage += `\n${rawMetadata}`;
  }
  const explicitCode =
    readProviderErrorField(error, "errorCode") ??
    readProviderErrorField(error, "code") ??
    readProviderErrorField(nestedError, "code") ??
    (error?.cause ? readCauseCode(error) : undefined);
  let errorCode = explicitCode ?? (status === undefined ? undefined : String(status));
  if (
    (status === undefined || status === 401 || status === 403) &&
    isGenericTransportCode(explicitCode)
  ) {
    const record =
      typeof bodyValue === "string" && body
        ? safeParseJsonRecord(body)
        : asOptionalRecord(bodyValue);
    const message = readGatewayMessage(originalMessage);
    const label = record?.error ?? message?.error;
    if (label === "not_in_session" || label === "credential_not_found" || label === "no_service") {
      const wrapped =
        specificDiagnosticCode(error) ??
        specificDiagnosticCode(nestedError) ??
        (error?.cause ? readCauseCode(error, true) : undefined);
      const conflict = wrapped ?? specificDiagnosticCode(record) ?? specificDiagnosticCode(message);
      if (conflict === undefined) {
        errorCode =
          label === "not_in_session"
            ? "gateway_provider_not_in_session"
            : "gateway_credential_missing";
      } else if (status === undefined && typeof conflict === "number") {
        errorCode = String(conflict);
        errorMessage = `${conflict}: ${errorMessage}`;
      } else if (wrapped || (record && message)) {
        errorCode =
          conflict === "invalid_api_key" || conflict === "api_key_expired"
            ? conflict
            : "provider_error";
      }
    }
  }
  const errorType =
    readProviderErrorField(error, "errorType") ??
    readProviderErrorField(error, "type") ??
    readProviderErrorField(nestedError, "type");
  const projection: ProviderErrorProjection = {
    stopReason: signal?.aborted ? "aborted" : "error",
    errorMessage: stringifyField(errorMessage, 4096) ?? "Unknown provider error",
    ...(errorCode ? { errorCode: truncateUtf16Safe(errorCode, 256) } : {}),
    ...(errorType ? { errorType: truncateUtf16Safe(errorType, 256) } : {}),
    ...(body ? { errorBody: truncateField(body, 500) } : {}),
  };
  // The redacted object still has the selected status even when the JSON
  // formatter has to omit the entire body. Never keep the SDK response.
  const diagnostic = asOptionalRecord(bodyValue) ?? body;
  const failure = captureApiRejection(providerMessage, {
    status: rejectionStatus(error),
    error: diagnostic === nestedError ? undefined : nestedError,
    errorBody: diagnostic,
    errorCode,
    errorType,
    param: error?.param,
    message: providerMessage,
  });
  if (isRedactedDiagnosticJson(diagnostic)) {
    // Without the original details a wrapper alone cannot confirm rejection.
    failure.rejection = { message: "" };
  } else if (
    isRedactedDiagnosticJson(originalMessage) &&
    nestedError &&
    diagnostic === nestedError &&
    !nestedError.message &&
    Array.isArray(nestedError.attempts)
  ) {
    // The SDK's JSON display exceeded the text limit. The matching
    // redacted object still identifies its final attempt.
    const info = apiErrorInfo(nestedError, undefined, "rejection");
    failure.rejection = { ...info, message: info.message ?? "" };
  } else if (!failure.rejection && rawMetadata) {
    failure.rejection = { message: providerMessage, code: errorCode, type: errorType };
  }
  return { projection, failure };
}

export function projectProviderError(
  error: unknown,
  signal?: AbortSignal,
  retryAfterMsOverride?: number,
): ProviderErrorProjection {
  try {
    const replay = replayedProviderFailure(error);
    if (replay) {
      return { ...replay, stopReason: signal?.aborted ? "aborted" : replay.stopReason };
    }
    const retryAfterSeconds = resolveProviderErrorRetrySeconds(error);
    const projectedError = projectDiagnosticValue(error);
    let localSnapshot = projectedError;
    const ownedErrorCodes = new Set([
      LOCAL_SERVICE_ERROR_CODE,
      "openclaw.provider_headers_timeout",
    ]);
    let ownedErrorCode: string | undefined;
    const seenCauses = new Set<Record<string, unknown>>();
    for (
      let cause = asOptionalRecord(localSnapshot);
      cause && seenCauses.size < MAX_ERROR_GRAPH_NODES && !seenCauses.has(cause);
      cause = asOptionalRecord(cause.cause)
    ) {
      seenCauses.add(cause);
      const code = typeof cause.code === "symbol" ? Symbol.keyFor(cause.code) : undefined;
      if (code && ownedErrorCodes.has(code)) {
        localSnapshot = cause.message;
        ownedErrorCode = code;
        break;
      }
      // The SDK wraps this error as "Connection error." although the server answered.
      // Drop the web page, because its text would be read as a provider error.
      if (cause.code === "invalid_provider_content_type") {
        localSnapshot = { message: cause.message, code: cause.code, status: cause.status };
        break;
      }
    }
    let snapshot = localSnapshot;
    try {
      snapshot = providerErrorRedactor?.(localSnapshot) ?? localSnapshot;
    } catch {}
    const { projection, failure } = buildProjection(snapshot, signal);
    const verdict =
      localSnapshot === projectedError ? classifyRedactedMessage(error, projection) : undefined;
    if (ownedErrorCode) {
      projection.errorCode = ownedErrorCode;
    } else if (ownedErrorCodes.has(projection.errorCode ?? "")) {
      projection.errorCode = "provider_error";
    }
    if (retryAfterSeconds !== undefined) {
      const retryAfterMs = Math.ceil(retryAfterSeconds * 1000);
      if (Number.isSafeInteger(retryAfterMs)) {
        projection.retryAfterMs = retryAfterMs;
      } else {
        projection.retryAfterMs = null;
      }
      const suffix = `; Retry-After: ${retryAfterSeconds} seconds`;
      projection.errorMessage = `${truncateUtf16Safe(projection.errorMessage, 4096 - suffix.length)}${suffix}`;
    }
    if (projection.stopReason === "error" && retryAfterMsOverride !== undefined) {
      projection.retryAfterMs = Number.isSafeInteger(retryAfterMsOverride)
        ? retryAfterMsOverride
        : null;
    }
    recordProviderMessageVerdict(projection, verdict);
    return rememberProviderFailure(projection, failure);
  } catch {
    return {
      stopReason: signal?.aborted ? "aborted" : "error",
      errorMessage: "Unknown provider error",
    };
  }
}
