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

function previewErrorBody(body: string): string {
  const limit = 500;
  if (body.length <= limit) {
    return body;
  }
  // Keep the matching failure from a redacted diagnostic. Clipping JSON in
  // the middle can turn a summary error or a 503 into an effort rejection.
  const payload = safeParseJsonRecord(body);
  const wrapper = asOptionalRecord(payload?.error);
  const outer = wrapper ?? payload;
  const attempts = outer?.attempts;
  const last = Array.isArray(attempts) ? asOptionalRecord(attempts.at(-1)) : undefined;
  const encode = (selected?: unknown) => {
    if (!last) {
      return stableStringify(selected);
    }
    // Only the wrapper message is needed to match a proxy failure. A trace
    // on either envelope can otherwise displace the final upstream status.
    const preview = {
      ...(typeof outer?.message === "string" ? { message: outer.message } : {}),
      attempts: [
        {
          ...(last.status === undefined ? {} : { status: last.status }),
          ...(selected === undefined ? {} : { details: selected }),
        },
      ],
    };
    return stableStringify(wrapper ? { error: preview } : preview);
  };
  if (last) {
    const compact = encode(last.details);
    if (compact.length <= limit) {
      return compact;
    }
  }

  // Apply the same field budget to ordinary errors and proxy details.
  // A provider code can rule out a retry even if the message is too long.
  const detail = last ? asOptionalRecord(last.details) : payload;
  const nested = asOptionalRecord(detail?.error);
  const source = nested ?? detail;
  const keepLabels = (value: Record<string, unknown> | undefined) =>
    Object.fromEntries(
      Object.entries(value ?? {}).filter(
        ([key, field]) =>
          ["code", "type", "param", "status", "statusCode"].includes(key) &&
          (typeof field === "string" || typeof field === "number"),
      ),
    );
  const labels = keepLabels(source);
  const envelope = nested ? keepLabels(detail) : {};
  if (!last && !Object.keys(labels).length && !Object.keys(envelope).length) {
    return truncateField(body, limit);
  }
  const candidates =
    typeof source?.message === "string" && source.message.length <= limit
      ? [{ ...labels, message: source.message }, labels]
      : [labels];
  for (const fields of candidates) {
    if (!Object.keys(fields).length || (!last && !("message" in fields))) {
      continue;
    }
    const labeled = encode(nested ? { ...envelope, error: fields } : fields);
    if (labeled.length <= limit) {
      return labeled;
    }
  }
  if (last) {
    const statusOnly = encode();
    if (statusOnly.length <= limit) {
      return statusOnly;
    }
  }
  return truncateField(body, limit);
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
  return {
    stopReason: signal?.aborted ? "aborted" : "error",
    errorMessage: stringifyField(errorMessage, 4096) ?? "Unknown provider error",
    ...(errorCode ? { errorCode: truncateUtf16Safe(errorCode, 256) } : {}),
    ...(errorType ? { errorType: truncateUtf16Safe(errorType, 256) } : {}),
    ...(body ? { errorBody: previewErrorBody(body) } : {}),
  };
}

export function projectProviderError(
  error: unknown,
  signal?: AbortSignal,
): ProviderErrorProjection {
  try {
    const retryAfterSeconds = resolveProviderErrorRetrySeconds(error);
    let localSnapshot = projectDiagnosticValue(error);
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
    } catch {}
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
        projection.retryAfterMs = null;
      }
      const suffix = `; Retry-After: ${retryAfterSeconds} seconds`;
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
