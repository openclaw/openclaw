import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { inspectTlsCertificateError } from "../infra/tls-certificate-errors.js";
import { extractHttpResponseBody } from "./http-error-response.js";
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
  if (record.type === "error") {
    return true;
  }
  if (typeof record.request_id === "string" || typeof record.requestId === "string") {
    return true;
  }
  const error = asOptionalRecord(record.error);
  return (
    [error?.message, error?.type, error?.code].some((value) => typeof value === "string") ||
    typeof record.error === "string"
  );
}

export function parseApiErrorPayload(raw?: string): ErrorPayload | null {
  const trimmed = normalizeOptionalString(raw);
  if (!trimmed) {
    return null;
  }
  const candidate = trimmed.replace(ERROR_PAYLOAD_PREFIX_RE, "").trim();
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
    return null;
  }
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return isErrorPayloadObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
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

export function readPrimaryApiErrorCode(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const response = extractErrorHttpStatus(raw);
  if (response && response.code !== 400) {
    return undefined;
  }
  const candidate = response?.rest ?? raw.trim();
  const body = candidate.replace(
    /; Retry-After: (?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity) seconds$/i,
    "",
  );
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

export function parseApiErrorInfo(raw?: string) {
  const trimmed = normalizeOptionalString(raw);
  if (!trimmed) {
    return null;
  }

  let httpCode: string | undefined;
  let candidate = trimmed;

  const httpPrefix = extractLeadingHttpStatus(candidate);
  if (httpPrefix) {
    httpCode = String(httpPrefix.code);
    candidate = httpPrefix.rest;
  }

  let payload = parseApiErrorPayload(candidate);
  if (!payload) {
    return null;
  }
  for (let depth = 0; depth < 4; depth++) {
    const attempts: unknown = asOptionalRecord(payload.error)?.attempts;
    const finalAttempt = Array.isArray(attempts) ? asOptionalRecord(attempts.at(-1)) : undefined;
    const details = finalAttempt?.details;
    if (!isErrorPayloadObject(details)) {
      break;
    }
    payload = details;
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
  const code = errorCode ?? readStringField(payload, "code");
  return {
    httpCode,
    type: type ?? readStringField(payload, "type"),
    ...(code === undefined ? {} : { code }),
    message:
      readStringField(error, "message") ??
      readStringField(payload, "message") ??
      readStringField(payload, "error"),
    requestId: readStringField(payload, "request_id") ?? readStringField(payload, "requestId"),
  };
}

export const GATEWAY_CREDENTIAL_ERROR_TITLE =
  "The credential gateway couldn't find credentials for this model provider.";
export const GATEWAY_CREDENTIAL_RECOVERY_GUIDANCE =
  "Add or reconnect the provider in your gateway or credential vault, then try again.";
// Machine labels a credential gateway answers with, in place of the provider's
// auth failure, when it holds nothing to add to the request.
const GATEWAY_CREDENTIAL_ERROR_LABELS = new Set([
  "credential_not_found",
  "no_service",
  "not_in_session",
]);

function isGatewayCredentialErrorLabel(value: unknown): boolean {
  return typeof value === "string" && GATEWAY_CREDENTIAL_ERROR_LABELS.has(value);
}

export function isGatewayCredentialError(raw?: string, code?: unknown): boolean {
  const response = raw ? extractErrorHttpStatus(raw) : null;
  const info = parseApiErrorInfo(response?.rest ?? raw);
  return [code, info?.code, info?.type].some(isGatewayCredentialErrorLabel);
}

/**
 * Gateway-owned credentials cannot be repaired by changing an OpenClaw login.
 * Never project the gateway's instructions, host, or setup URL into display copy.
 */
export function formatGatewayCredentialError(raw?: string, code?: unknown): string | undefined {
  return isGatewayCredentialError(raw, code)
    ? `${GATEWAY_CREDENTIAL_ERROR_TITLE} ${GATEWAY_CREDENTIAL_RECOVERY_GUIDANCE}`
    : undefined;
}

export function formatRawAssistantErrorForUi(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return "LLM request failed with an unknown error.";
  }

  const credentialCopy = formatGatewayCredentialError(trimmed);
  if (credentialCopy) {
    return credentialCopy;
  }

  if (trimmed === MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE) {
    return MALFORMED_STREAMING_FRAGMENT_USER_MESSAGE;
  }

  if (isGenericProviderInternalError(trimmed)) {
    return GENERIC_PROVIDER_INTERNAL_ERROR_USER_MESSAGE;
  }

  if (isCloudflareOrHtmlErrorPage(trimmed)) {
    return "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
  }

  const httpMatch = extractHttpStatusMatch(trimmed.match(HTTP_STATUS_PREFIX_RE));
  if (httpMatch) {
    if (!httpMatch.rest.startsWith("{")) {
      return `HTTP ${httpMatch.code}: ${httpMatch.rest}`;
    }
  }

  const info = parseApiErrorInfo(trimmed);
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
