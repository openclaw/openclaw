import { asOptionalRecord, stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { ownDataValue } from "../internal/provider-attempt.js";
import {
  httpDiagnosticTimingStatus,
  httpTimingStatus,
  httpTimingStatusesConflict,
  resolveProviderErrorRetrySeconds,
  selectProviderErrorBody,
} from "../internal/retry-after.js";
import {
  isRedactedDiagnosticJson,
  projectDiagnosticValue,
  redactDiagnosticText,
} from "./credential-redaction.js";
import {
  apiErrorInfo,
  captureApiRejection,
  httpRetryEvidence,
  PROVIDER_TRUNCATION_SUFFIX,
  rejectionStatus,
  replayedProviderFailure,
  rememberProviderFailure,
  retryTimingText,
  selectedTimingRecord,
  timingDetails,
} from "./provider-failure.js";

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
  return text.length <= maxLength
    ? text
    : `${truncateUtf16Safe(text, maxLength)}${PROVIDER_TRUNCATION_SUFFIX}`;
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

function projectionSource(snapshot: unknown) {
  const error = asOptionalRecord(snapshot);
  const response = asOptionalRecord(error?.response);
  const responseError = asOptionalRecord(response?.error);
  const nestedError =
    asOptionalRecord(error?.error) ??
    responseError ??
    asOptionalRecord(asOptionalRecord(error?.payload)?.error);
  const selected = selectProviderErrorBody(error);
  const bodyValue = selected.body ?? nestedError;
  const primaryFromResponse =
    selected.body != null
      ? selected.fromResponse
      : responseError !== undefined && nestedError === responseError;
  return { error, response, responseError, nestedError, bodyValue, primaryFromResponse };
}

export function providerTimingBody(snapshot: unknown): {
  body: unknown;
  excludedPrimaryTiming?: true;
} {
  const { error, response, bodyValue, primaryFromResponse } = projectionSource(snapshot);
  const preview = asOptionalRecord(timingDetails(bodyValue));
  const body = preview ?? bodyValue ?? snapshot;
  const sdkCarriers = [
    [error?.error, undefined],
    [response?.error, response],
    [response?.body, response],
    [response?.data, response],
  ] as const;
  const { record, payload, selectedAttempt } = selectedTimingRecord(
    preview ?? { message: bodyValue },
  );
  const activeHttpStatus = httpTimingStatus(error) ?? httpTimingStatus(response);
  const conflicts = (candidate: unknown) =>
    httpTimingStatusesConflict(activeHttpStatus, httpDiagnosticTimingStatus(candidate));
  const staleResponse = conflicts(response);
  if (
    primaryFromResponse &&
    (staleResponse || conflicts(preview) || (!selectedAttempt && conflicts(record)))
  ) {
    // The SDK can preserve a previous response here even when it is the only body available.
    return { body: undefined, excludedPrimaryTiming: true };
  }
  const identity = (...keys: string[]) => {
    for (const source of [record, payload, selectedAttempt]) {
      for (const key of keys) {
        const value = readProviderErrorField(source, key);
        if (value) {
          return value;
        }
      }
    }
    return undefined;
  };
  const statuses = (sources: (Record<string, unknown> | undefined)[]) =>
    sources
      .flatMap((source) => [
        readProviderErrorField(source, "status"),
        readProviderErrorField(source, "statusCode"),
      ])
      .filter((value): value is string => Boolean(value));
  const selected = statuses([record, payload, selectedAttempt]);
  // A matching carrier may only contain Help. Reconcile every matching detail list.
  const companionDetails = sdkCarriers.flatMap(([carrier, transport]) => {
    const envelope = asOptionalRecord(timingDetails(carrier));
    if (!envelope || carrier === bodyValue) {
      return [];
    }
    // A matching upstream attempt cannot make a different SDK response current.
    if (transport && (staleResponse || conflicts(envelope))) {
      return [];
    }
    const {
      record: sdk,
      payload: sdkPayload,
      selectedAttempt: sdkAttempt,
    } = selectedTimingRecord(envelope);
    if (!Array.isArray(sdk.details) || (transport && !sdkAttempt && conflicts(sdk))) {
      return [];
    }
    const message = readProviderErrorField(sdk, "message");
    if (!message || identity("message") !== message) {
      return [];
    }
    for (const keys of [["param"], ["code"], ["type"], ["requestId", "request_id"]]) {
      const value = identity(...keys);
      const other = keys.map((key) => readProviderErrorField(sdk, key)).find(Boolean);
      if (value && other && value !== other) {
        return [];
      }
    }
    const other = statuses([sdk, sdkPayload, sdkAttempt]);
    for (const numeric of [true, false]) {
      const sameKind = (value: string) => /^[1-5]\d{2}$/u.test(value) === numeric;
      const left =
        selected.find(sameKind) ??
        (numeric && !selectedAttempt ? activeHttpStatus?.toString() : undefined);
      if (left && other.some((value) => sameKind(value) && left !== value)) {
        return [];
      }
    }
    return [sdk.details];
  });
  return { body: companionDetails.length ? [body, ...companionDetails] : body };
}

function buildProjection(
  snapshot: unknown,
  signal: AbortSignal | undefined,
  excludedPrimaryTiming: true | undefined,
) {
  const { error, response, responseError, nestedError, bodyValue } = projectionSource(snapshot);
  // A rejected SDK body remains visible, but cannot supply failure labels.
  const activeError =
    excludedPrimaryTiming && nestedError === responseError ? undefined : nestedError;
  const status = [error?.status, error?.statusCode, response?.status, response?.statusCode].find(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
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
    readProviderErrorField(activeError, "code") ??
    (error?.cause ? readCauseCode(error) : undefined);
  let errorCode = explicitCode ?? (status === undefined ? undefined : String(status));
  if (
    !excludedPrimaryTiming &&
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
    readProviderErrorField(activeError, "type");
  const projection: ProviderErrorProjection = {
    stopReason: signal?.aborted ? "aborted" : "error",
    errorMessage: stringifyField(errorMessage, 4096) ?? "Unknown provider error",
    ...(errorCode ? { errorCode: truncateUtf16Safe(errorCode, 256) } : {}),
    ...(errorType ? { errorType: truncateUtf16Safe(errorType, 256) } : {}),
    ...(body ? { errorBody: truncateField(body, 500) } : {}),
  };
  // The redacted object still has the selected status even when the JSON
  // formatter has to omit the entire body. Never keep the SDK response.
  const diagnostic = excludedPrimaryTiming ? undefined : (asOptionalRecord(bodyValue) ?? body);
  const activeMessage = excludedPrimaryTiming
    ? readProviderErrorField(error, "message")
    : providerMessage;
  const failure = captureApiRejection(activeMessage, {
    status: rejectionStatus(error),
    error: diagnostic === activeError ? undefined : activeError,
    errorBody: diagnostic,
    errorCode,
    errorType,
    param: error?.param,
    message: activeMessage,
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
  } else if (!excludedPrimaryTiming && !failure.rejection && rawMetadata) {
    failure.rejection = { message: providerMessage, code: errorCode, type: errorType };
  }
  return { projection, failure };
}

export function projectProviderError(
  error: unknown,
  signal?: AbortSignal,
  retryAfterMsOverride?: number | null,
): ProviderErrorProjection {
  try {
    const replay = replayedProviderFailure(error);
    if (replay) {
      return { ...replay, stopReason: signal?.aborted ? "aborted" : replay.stopReason };
    }
    let localSnapshot = projectDiagnosticValue(error);
    const timing = providerTimingBody(localSnapshot);
    const ownedErrorCodes = new Set([
      LOCAL_SERVICE_ERROR_CODE,
      "openclaw.provider_headers_timeout",
    ]);
    let ownedErrorCode: string | undefined;
    for (
      let cause = asOptionalRecord(localSnapshot);
      cause;
      cause = asOptionalRecord(cause.cause)
    ) {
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
    const { projection, failure } = buildProjection(snapshot, signal, timing.excludedPrimaryTiming);
    const hasRetryTiming = retryAfterMsOverride !== undefined && projection.stopReason === "error";
    // Preserve the retry note used by existing readers. The selected floor
    // owns its value, including explicit absence after discarding a preview.
    const resolvedRetrySeconds =
      typeof retryAfterMsOverride === "number" &&
      retryAfterMsOverride >= 0 &&
      Number.isSafeInteger(retryAfterMsOverride)
        ? retryAfterMsOverride / 1000
        : undefined;
    const retryAfterSeconds = hasRetryTiming
      ? resolvedRetrySeconds
      : resolveProviderErrorRetrySeconds(
          error,
          Date.now(),
          (text) => retryTimingText(text, failure.rejection),
          timing.body,
          timing.excludedPrimaryTiming,
        );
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
      const limit = 4096 - suffix.length;
      const message = projection.errorMessage;
      projection.errorMessage =
        (message.length <= limit
          ? message
          : truncateField(message, limit - PROVIDER_TRUNCATION_SUFFIX.length)) + suffix;
    }
    if (timing.excludedPrimaryTiming) {
      // Keep display diagnostics intact. Only the SDK headline can supply text timing.
      failure.retryBodyExcluded = true;
      failure.status = httpTimingStatus(localSnapshot) ?? failure.status;
      failure.retryDiagnostic = redactDiagnosticText(
        readProviderErrorField(asOptionalRecord(snapshot), "message") ?? "",
      );
    }
    if (hasRetryTiming) {
      failure.retryTimingResolved = true;
      const evidence = asOptionalRecord(ownDataValue(error, httpRetryEvidence));
      if (evidence?.parameterRejected === true) {
        failure.parameterRejected = true;
      }
      if (typeof evidence?.message === "string") {
        failure.retryDiagnostic = evidence.message;
      }
      if (retryAfterMsOverride === null) {
        delete projection.retryAfterMs;
      } else {
        projection.retryAfterMs = Number.isSafeInteger(retryAfterMsOverride)
          ? retryAfterMsOverride
          : null;
      }
    }
    return rememberProviderFailure(projection, failure);
  } catch {
    return {
      stopReason: signal?.aborted ? "aborted" : "error",
      errorMessage: "Unknown provider error",
    };
  }
}
