import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { inspectTlsCertificateError } from "../infra/tls-certificate-errors.js";
import { extractHttpResponseBody } from "./http-error-response.js";
import { CLAUDE_FIVE_HOUR_LIMIT_CODE } from "./provider-run-failure-shape.js";
const ERROR_PAYLOAD_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|apierror|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error)(?:\s+\d{3})?[:\s-]+/i;
const HTTP_STATUS_DELIMITER_RE = /(?:\s*:\s*|\s+)/;
const HTTP_STATUS_PREFIX_RE = new RegExp(
  `^(?:http\\s*)?(\\d{3})${HTTP_STATUS_DELIMITER_RE.source}(.+)$`,
  "i",
);
const HTTP_STATUS_CODE_PREFIX_RE = new RegExp(
  `^(?:http\\s*)?(\\d{3})(?:${HTTP_STATUS_DELIMITER_RE.source}([\\s\\S]+))?$`,
  "i",
);
const PROVIDER_WRAPPED_HTTP_STATUS_RE =
  /^(?:[a-z][\w-]*(?:\s+[a-z][\w-]*){0,3}\s+)?api\s*error\s*\((\d{3})\)(?:\s*:\s*([\s\S]*))?$/i;
const LABELED_HTTP_STATUS_RE =
  /^(?:status code|unexpected status|http status)\s*[:=]?\s*(\d{3})\b(?:\s*[:,]?\s*(?:message\s*:\s*)?([\s\S]*))?$/i;
const ERROR_STATUS_ENVELOPE_RE = /^error\s*[:,]\s*/i;
const HTML_ERROR_PREFIX_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const HTML_CLOSE_RE = /<\/html>/i;
const CLOUDFLARE_HTML_ERROR_CODES = new Set([521, 522, 523, 524, 525, 526, 530]);
const STANDALONE_HTML_ERROR_HINT_RE =
  /\bcloudflare\b|cdn-cgi\/challenge-platform|challenge-error-text|enable javascript and cookies to continue|access denied|forbidden|service unavailable|bad gateway|web server is down|captcha|attention required/i;
const GENERIC_PROVIDER_INTERNAL_ERROR_RE = /an error occurred while processing your request/i;
const SUPPORT_REQUEST_ID_RE = /(?:request[\s_-]*id)\s*[:#]?\s*([a-z0-9][a-z0-9_-]{6,}[a-z0-9])/i;
const GENERIC_PROVIDER_INTERNAL_ERROR_USER_MESSAGE =
  "The AI service returned an internal error. Please try again in a moment.";

export const MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE =
  "OpenClaw transport error: malformed_streaming_fragment";
export const POSSIBLE_TOOL_SIDE_EFFECTS_NOTE =
  "Note: some tool actions may have already been executed — please verify before retrying.";
export function formatRoleOrderingError(raw: string): string | undefined {
  return /incorrect role information|roles must alternate/i.test(raw)
    ? "Message ordering conflict - please try again. If this persists, use /new to start a fresh session."
    : undefined;
}

export function formatContextOverflowLimitGuidance(provider: string, tokens: number): string {
  return (
    `The server's context limit is ${tokens.toLocaleString("en-US")} tokens. ` +
    `Set models.providers.${provider}.models[].contextWindow (or contextTokens) to that limit or lower. ` +
    "Reduce the prompt or use a larger-context model if it still cannot fit."
  );
}

export const CONTEXT_OVERFLOW_ERROR_TITLE = "Context overflow: prompt too large for the model.";
export const CONTEXT_OVERFLOW_RECOVERY_GUIDANCE =
  "Try /reset (or /new) to start a fresh session, or use a larger-context model.";
export const CONTEXT_OVERFLOW_ERROR_MESSAGE = `${CONTEXT_OVERFLOW_ERROR_TITLE} ${CONTEXT_OVERFLOW_RECOVERY_GUIDANCE}`;
export const GATEWAY_CREDENTIAL_COPY = {
  gateway_credential_missing:
    "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.",
  gateway_provider_not_in_session:
    "This provider is connected but isn’t included in the current credential gateway session. Add it to that session, then try again.",
};
const MALFORMED_STREAMING_FRAGMENT_USER_MESSAGE =
  "LLM streaming response contained a malformed fragment. Please try again.";

type ErrorPayload = Record<string, unknown>;

const PROVIDER_PRECAUTION_NOTICE =
  "Chat stopped as a precaution. Review the findings, or reset the chat (Reset chat in the review dialog, or /reset in a chat channel).";
const PROVIDER_LEGACY_MISALIGNMENT_NOTICE =
  "The provider stopped this request as a safety precaution (misalignment).";
export const PROVIDER_CYBER_POLICY_NOTICE =
  "The provider stopped this reply under its cybersecurity policy. Check any tool results first.";
const PROVIDER_REFUSAL_NOTICE_RE =
  /^The provider refused this request(?: \(category: [a-zA-Z0-9_-]{1,64}\))?\. Revise the request and try again\.$/u;

export function withToolSideEffectsNotice(text: string): string {
  const suffix = ` ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
  return text === PROVIDER_CYBER_POLICY_NOTICE || text.endsWith(suffix) ? text : `${text}${suffix}`;
}

export function isProviderRefusalNoticeText(text: string): boolean {
  const suffix = ` ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
  const notice = text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
  return (
    notice === PROVIDER_CYBER_POLICY_NOTICE ||
    notice === PROVIDER_PRECAUTION_NOTICE ||
    notice === PROVIDER_LEGACY_MISALIGNMENT_NOTICE ||
    PROVIDER_REFUSAL_NOTICE_RE.test(notice)
  );
}

export function resolveSettledProviderRefusalNotice(
  settledText: string | undefined,
  provisionalText: string | undefined,
): string | undefined {
  return settledText &&
    isProviderRefusalNoticeText(settledText) &&
    (!provisionalText || settledText === withToolSideEffectsNotice(provisionalText))
    ? settledText
    : undefined;
}

export const PROVIDER_CYBER_POLICY_ERROR_CODE = "cyber_policy";

export function isPublicProviderFailureCode(code: unknown) {
  return (
    code === PROVIDER_CYBER_POLICY_ERROR_CODE ||
    code === CLAUDE_FIVE_HOUR_LIMIT_CODE ||
    code === "item_conflict" ||
    code === "persistent_chain_lost"
  );
}

export function formatProviderCyberPolicyText(errorCode: unknown): string | undefined {
  return errorCode === PROVIDER_CYBER_POLICY_ERROR_CODE ? PROVIDER_CYBER_POLICY_NOTICE : undefined;
}

export function resolvePublicLifecycleErrorNotice(
  data:
    | {
        errorNotice?: unknown;
        errorObservation?: unknown;
        summaryAsTitle?: unknown;
        providerAuthoredErrorNotice?: unknown;
      }
    | undefined,
): { text: string; source: "policy" | "provider" | "host" } | undefined {
  const policy = formatProviderCyberPolicyText(
    asOptionalRecord(data?.errorObservation)?.providerErrorCode,
  );
  if (policy) {
    return { text: policy, source: "policy" };
  }
  return data?.summaryAsTitle === true && typeof data.errorNotice === "string" && data.errorNotice
    ? {
        text: data.errorNotice,
        source: data.providerAuthoredErrorNotice === true ? "provider" : "host",
      }
    : undefined;
}

export function formatProviderRefusalText(message: {
  diagnostics?: unknown;
  errorCode?: unknown;
}): string | undefined {
  const cyberPolicy = formatProviderCyberPolicyText(message.errorCode);
  if (cyberPolicy) {
    return cyberPolicy;
  }
  const refusal = Array.isArray(message.diagnostics)
    ? message.diagnostics.find(
        (diagnostic) => asOptionalRecord(diagnostic)?.type === "provider_refusal",
      )
    : undefined;
  if (!refusal) {
    return message.errorCode === "misalignment_policy_violation"
      ? PROVIDER_LEGACY_MISALIGNMENT_NOTICE
      : undefined;
  }
  const category = asOptionalRecord(asOptionalRecord(refusal)?.details)?.category;
  const safeCategory =
    typeof category === "string" && /^[a-z0-9_-]{1,64}$/i.test(category) ? category : undefined;
  if (safeCategory === "misalignment") {
    return PROVIDER_PRECAUTION_NOTICE;
  }
  return `The provider refused this request${safeCategory ? ` (category: ${safeCategory})` : ""}. Revise the request and try again.`;
}

function isErrorPayloadObject(payload: unknown): payload is ErrorPayload {
  const record = asOptionalRecord(payload);
  if (!record) {
    return false;
  }
  if (record.type === "error" || typeof record.error === "string") {
    return true;
  }
  if (typeof record.request_id === "string" || typeof record.requestId === "string") {
    return true;
  }
  const error = asOptionalRecord(record.error);
  return [error?.message, error?.type, error?.code].some((value) => typeof value === "string");
}

function readDiagnostic(raw?: string) {
  const value = raw?.trim();
  if (!value?.endsWith("}")) {
    return undefined;
  }
  return safeParseJsonRecord(
    value.startsWith("{") ? value : value.replace(ERROR_PAYLOAD_PREFIX_RE, ""),
  );
}

export function parseApiErrorPayload(raw?: string): ErrorPayload | null {
  const payload = readDiagnostic(raw);
  return isErrorPayloadObject(payload) ? payload : null;
}

function extractHttpStatusMatch(
  match: RegExpMatchArray | null,
): { code: number; rest: string } | null {
  if (!match) {
    return null;
  }
  const code = Number(match[1]);
  if (!Number.isInteger(code) || code < 100 || code > 599) {
    return null;
  }
  return { code, rest: (match[2] ?? "").trim() };
}

export function extractLeadingHttpStatus(raw: string): { code: number; rest: string } | null {
  return extractHttpStatusMatch(raw.match(HTTP_STATUS_CODE_PREFIX_RE));
}

export function extractProviderWrappedHttpStatus(
  raw: string,
): { code: number; rest: string } | null {
  return extractHttpStatusMatch(raw.match(PROVIDER_WRAPPED_HTTP_STATUS_RE));
}

export function extractErrorHttpStatus(raw: string): { code: number; rest: string } | null {
  const candidate = raw.trim().replace(ERROR_STATUS_ENVELOPE_RE, "");
  return (
    extractLeadingHttpStatus(candidate) ??
    extractProviderWrappedHttpStatus(candidate) ??
    extractHttpStatusMatch(candidate.match(LABELED_HTTP_STATUS_RE))
  );
}

export function isCloudflareOrHtmlErrorPage(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    HTML_ERROR_PREFIX_RE.test(trimmed) &&
    HTML_CLOSE_RE.test(trimmed) &&
    STANDALONE_HTML_ERROR_HINT_RE.test(trimmed)
  ) {
    return true;
  }

  const status = extractHttpResponseBody(extractLeadingHttpStatus(trimmed));
  if (!status || status.code < 500) {
    return false;
  }

  if (CLOUDFLARE_HTML_ERROR_CODES.has(status.code)) {
    return true;
  }

  return (
    status.code < 600 && HTML_ERROR_PREFIX_RE.test(status.body) && HTML_CLOSE_RE.test(status.body)
  );
}

export function isGenericProviderInternalError(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    GENERIC_PROVIDER_INTERNAL_ERROR_RE.test(trimmed) &&
    (/help\.openai\.com/i.test(trimmed) || SUPPORT_REQUEST_ID_RE.test(trimmed))
  );
}

// The transport appends timing after a complete body. Leave the original
// diagnostic intact for retry scheduling and parse just the JSON here.
function stripRetryTiming(candidate: string): string {
  return candidate.replace(/; Retry-After: (?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity) seconds$/i, "");
}

export function readPrimaryApiErrorCode(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const response = extractErrorHttpStatus(raw);
  if (response && response.code !== 400) {
    return undefined;
  }
  const body = stripRetryTiming(response?.rest ?? raw.trim());
  if (!body.startsWith("{") || !body.endsWith("}")) {
    return undefined;
  }
  const code = asOptionalRecord(safeParseJsonRecord(body)?.error)?.code;
  return typeof code === "number" && Number.isSafeInteger(code)
    ? String(code)
    : typeof code === "string"
      ? code
      : undefined;
}

type ErrorDetailPurpose = "display" | "rejection";

export function parseApiErrorInfo(raw?: string, purpose: ErrorDetailPurpose = "display") {
  const trimmed = normalizeOptionalString(raw);
  if (!trimmed) {
    return null;
  }

  const httpPrefix = extractLeadingHttpStatus(trimmed);
  const payload = parseApiErrorPayload(stripRetryTiming(httpPrefix?.rest ?? trimmed));
  return payload ? apiErrorInfo(payload, httpPrefix?.code, purpose) : null;
}

function apiErrorInfo(
  initialPayload: ErrorPayload,
  status?: number,
  purpose: ErrorDetailPurpose = "display",
) {
  let payload = initialPayload;
  let attemptStatus: number | undefined;
  const httpCode = status === undefined ? undefined : String(status);
  for (let depth = 0; depth < 4; depth++) {
    const attempts: unknown = asOptionalRecord(payload.error)?.attempts;
    const finalAttempt = Array.isArray(attempts) ? asOptionalRecord(attempts.at(-1)) : undefined;
    // Display can use a wrapper when the upstream supplied no full error.
    // A retry needs that attempt's own status and field, even if the only
    // detail was plain text. Never borrow the wrapper's effort offer.
    if (!finalAttempt || (purpose === "display" && !isErrorPayloadObject(finalAttempt.details))) {
      break;
    }
    // A nested validation error cannot undo a transient failure anywhere
    // on the selected path. Earlier, unrelated attempts still do not count.
    if (isErrorStatus(finalAttempt.status) && !isNonValidationStatus(attemptStatus)) {
      attemptStatus = finalAttempt.status;
    }
    const { details } = finalAttempt;
    payload =
      typeof details === "string" ? { message: details } : (asOptionalRecord(details) ?? {});
  }

  const error = asOptionalRecord(payload.error);
  const errorCode = readStringField(error, "code");
  const errorType = readStringField(error, "type");
  const type = error
    ? errorCode !== undefined && !errorType
      ? errorCode
      : errorType
    : typeof payload.message === "string"
      ? readStringField(payload, "error")
      : undefined;
  // A proxy may report a validation status and a separate upstream
  // failure code. Keep both so neither can mask the other.
  const providerCode = error?.code ?? payload.code;
  const code = isErrorStatus(providerCode)
    ? String(providerCode)
    : (errorCode ?? readStringField(payload, "code"));
  // A proxy can reject different parameters on successive attempts. Keep
  // the parameter on the same object as the selected message.
  const message = readStringField(error, "message");
  const param = readStringField(message === undefined ? payload : error, "param");
  return {
    httpCode,
    ...(attemptStatus === undefined ? {} : { upstreamStatus: attemptStatus }),
    type: type ?? readStringField(payload, "type"),
    ...(code === undefined ? {} : { code }),
    ...(param === undefined ? {} : { param }),
    message: message ?? readStringField(payload, "message") ?? readStringField(payload, "error"),
    requestId: readStringField(payload, "request_id") ?? readStringField(payload, "requestId"),
  };
}

function isErrorStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

export function isNonValidationStatus(status: number | undefined): boolean {
  return status !== undefined && status !== 400 && status !== 422;
}

export type ApiRejection = {
  message: string;
  status?: number;
  errorCode?: string;
  errorType?: string;
  rejection?: {
    message: string;
    param?: string;
    code?: string;
    type?: string;
    upstreamStatus?: number;
  };
};

function rejectionStatus(body?: Record<string, unknown>) {
  const response = asOptionalRecord(body?.response);
  return [body?.status, body?.statusCode, response?.status, response?.statusCode].find(
    (value): value is number =>
      typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599,
  );
}

// The SDK may expose the field in its bounded response body or directly on
// the error. Pair it with the displayed message, or with the final attempt
// when a proxy supplied that message on behalf of several requests.
export function captureApiRejection(
  message = "",
  details?: unknown,
  projection?: { errorBody?: string; errorCode?: string; errorType?: string },
): ApiRejection {
  const sdk = asOptionalRecord(details);
  const fields = projection ?? sdk;
  const detached = readDiagnostic(
    typeof details === "string" ? details : readStringField(fields, "errorBody"),
  );
  const result: ApiRejection = { message };
  for (const key of ["errorCode", "errorType"] as const) {
    const label = readStringField(fields, key);
    if (label) {
      result[key] = label;
    }
  }
  if (!message || (!sdk && !detached)) {
    return result;
  }
  const status = rejectionStatus(sdk);
  if (status !== undefined) {
    result.status = status;
  }
  const text = (value: string) =>
    stripRetryTiming(extractErrorHttpStatus(value)?.rest ?? value.trim());
  const actual = text(message);
  // A proxy attempt is self-contained. Prefer the complete SDK attempt
  // when available since a bounded preview may contain only its labels.
  const attached = asOptionalRecord(sdk?.error) ?? sdk;
  const sources = Array.isArray(attached?.attempts) ? [sdk, detached] : [detached, sdk];
  for (const body of sources) {
    if (!body) {
      continue;
    }
    const outer = asOptionalRecord(body.error) ?? body;
    const proxy = Array.isArray(outer.attempts);
    const info = apiErrorInfo(proxy ? { error: outer } : body, undefined, "rejection");
    const wrapped = proxy && readStringField(outer, "message");
    // Responses adds the provider code to error and response.failed events.
    // Match only that diagnostic's code so a different error cannot supply the field.
    const detail = info.message && text(info.message);
    const tagged = detail && info.code && `${info.code}: ${detail}`;
    const matched =
      (detail && detail === actual) ||
      (tagged && (tagged === actual || `Error Code ${tagged}` === actual)) ||
      (wrapped && text(wrapped) === actual);
    if (!matched) {
      continue;
    }
    // A detached diagnostic cannot override the transport status.
    if (body === detached && status === undefined && !extractErrorHttpStatus(message)) {
      const bodyStatus = rejectionStatus(body);
      if (bodyStatus !== undefined) {
        result.status = bodyStatus;
      }
    }
    if (!proxy && !info.param && !info.code && !info.type) {
      continue;
    }
    // A matching SDK body and exception can each supply a missing field.
    // A proxy's final attempt owns all three, even when it omitted one.
    const prior = proxy ? undefined : result.rejection;
    const param = prior?.param ?? info.param;
    const code = prior?.code ?? info.code ?? (proxy ? undefined : result.errorCode);
    const type = prior?.type ?? info.type ?? (proxy ? undefined : result.errorType);
    result.rejection = {
      message: info.message ?? "",
      ...(info.upstreamStatus === undefined ? {} : { upstreamStatus: info.upstreamStatus }),
      ...(param ? { param } : {}),
      ...(code ? { code } : {}),
      ...(type && type !== code ? { type } : {}),
    };
    if (proxy) {
      break;
    }
  }
  return result;
}

function isSpecificProviderCode(value: unknown): boolean {
  return typeof value === "string" && !/^(?:40[13]|ERR_BAD_REQUEST|ERR_BAD_RESPONSE)?$/.test(value);
}

function gatewayFailureFromPayload(
  payload: ErrorPayload | undefined,
  code: unknown,
  body?: string,
  status?: number,
): keyof typeof GATEWAY_CREDENTIAL_COPY | undefined {
  if (status !== undefined && status !== 401 && status !== 403) {
    return undefined;
  }
  const projected =
    code === "gateway_credential_missing" || code === "gateway_provider_not_in_session"
      ? code
      : undefined;
  if (!projected && isSpecificProviderCode(code)) {
    return undefined;
  }
  const bodyResponse = body ? extractErrorHttpStatus(body) : null;
  if (bodyResponse && bodyResponse.code !== 401 && bodyResponse.code !== 403) {
    return undefined;
  }
  const details = readDiagnostic(bodyResponse?.rest ?? body);
  const label = details?.error ?? payload?.error;
  const failure =
    projected ??
    (label === "not_in_session"
      ? "gateway_provider_not_in_session"
      : label === "credential_not_found" || label === "no_service"
        ? "gateway_credential_missing"
        : undefined);
  if (!failure) {
    return undefined;
  }
  for (const record of [payload, details]) {
    const http = record?.status ?? record?.statusCode;
    if (
      (typeof http === "number" && http !== 401 && http !== 403) ||
      isSpecificProviderCode(record?.code) ||
      isSpecificProviderCode(asOptionalRecord(record?.error)?.code)
    ) {
      return undefined;
    }
  }
  return failure;
}

export function readGatewayCredentialFailure(
  raw?: string,
  code?: unknown,
  status?: number,
  body?: string,
): keyof typeof GATEWAY_CREDENTIAL_COPY | undefined {
  if (status !== undefined && status !== 401 && status !== 403) {
    return undefined;
  }
  if (
    code !== "gateway_credential_missing" &&
    code !== "gateway_provider_not_in_session" &&
    !raw?.includes("{") &&
    !body?.includes("{")
  ) {
    return undefined;
  }
  const response = raw ? extractErrorHttpStatus(raw) : null;
  const payload = readDiagnostic(response?.rest ?? raw);
  return gatewayFailureFromPayload(payload, code, body, response?.code);
}

export function formatGatewayCredentialError(
  raw?: string,
  code?: unknown,
  status?: number,
  body?: string,
): string | undefined {
  const failure = readGatewayCredentialFailure(raw, code, status, body);
  return failure && GATEWAY_CREDENTIAL_COPY[failure];
}

export function formatRawAssistantErrorForUi(raw?: string, code?: unknown, body?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return "LLM request failed with an unknown error.";
  }

  const leading = extractLeadingHttpStatus(trimmed);
  const candidate = leading?.rest ?? trimmed;
  const json = candidate.startsWith("{");
  const payload = json ? readDiagnostic(candidate) : undefined;
  const gateway = json
    ? gatewayFailureFromPayload(payload, code, body, leading?.code)
    : readGatewayCredentialFailure(trimmed, code, leading?.code, body);
  if (gateway) {
    return GATEWAY_CREDENTIAL_COPY[gateway];
  }

  if (trimmed === MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE) {
    return MALFORMED_STREAMING_FRAGMENT_USER_MESSAGE;
  }

  if (isGenericProviderInternalError(trimmed)) {
    return GENERIC_PROVIDER_INTERNAL_ERROR_USER_MESSAGE;
  }

  if ((!json || (leading && leading.code >= 500)) && isCloudflareOrHtmlErrorPage(trimmed)) {
    return "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
  }

  if (!json) {
    const httpMatch = extractHttpStatusMatch(trimmed.match(HTTP_STATUS_PREFIX_RE));
    if (httpMatch && !httpMatch.rest.startsWith("{")) {
      return `HTTP ${httpMatch.code}: ${httpMatch.rest}`;
    }
  }

  const info = json
    ? isErrorPayloadObject(payload)
      ? apiErrorInfo(payload, leading?.code)
      : null
    : parseApiErrorInfo(trimmed);
  if (info?.message) {
    const prefix = info.httpCode ? `HTTP ${info.httpCode}` : "LLM error";
    const type = info.type ? ` ${info.type}` : "";
    return `${prefix}${type}: ${info.message}`;
  }

  return trimmed.length > 600 ? `${truncateUtf16Safe(trimmed, 600)}…` : trimmed;
}

const CONNECTION_FAILED_MESSAGE =
  "Couldn't connect to the AI service. Check your connection, then try again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
const TRANSPORT_ERRORS = [
  {
    code: /\beconnrefused\b/i,
    phrases: /connection refused|actively refused/i,
    message: CONNECTION_FAILED_MESSAGE,
  },
  {
    code: /\beconnreset\b|\beconnaborted\b|\benetreset\b|\bepipe\b/i,
    phrases: /socket hang up|connection reset|connection aborted/i,
    message:
      "Lost the connection to the AI service. Check the conversation before trying again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
  },
  {
    code: /\benotfound\b|\beai_again\b|\benetunreach\b|\behostunreach\b|\behostdown\b/i,
    phrases:
      /getaddrinfo|no such host|\bdns\b|network is unreachable|host is unreachable|fetch failed|connection error|network request failed/i,
    message: CONNECTION_FAILED_MESSAGE,
  },
];

export function isKnownTransportErrorCode(value: string): boolean {
  return (
    value === "UND_ERR_BODY_TIMEOUT" ||
    TRANSPORT_ERRORS.some(({ code }) => code.exec(value)?.[0] === value) ||
    inspectTlsCertificateError({ code: value })?.code === value
  );
}

export function formatTransportErrorCopy(raw: string): string | undefined {
  if (!raw || isCloudflareOrHtmlErrorPage(raw)) {
    return undefined;
  }
  for (const { code, phrases, message } of TRANSPORT_ERRORS) {
    if (code.test(raw) || phrases.test(raw)) {
      return message;
    }
  }
  if (raw.includes("网络错误") || raw.includes("网络异常") || raw.includes("连接错误")) {
    return CONNECTION_FAILED_MESSAGE;
  }
  return undefined;
}
