import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  apiErrorInfo,
  extractHttpStatusMatch,
  extractLeadingHttpStatus,
  extractProviderWrappedHttpStatus,
  extractSingleLineHttpStatus,
  extractErrorHttpStatus,
  readDiagnostic,
  isErrorPayloadObject,
  parseApiErrorInfo,
  stripRetryTiming,
  type ErrorPayload,
} from "../../packages/ai/src/utils/provider-failure.js";
import { inspectTlsCertificateError } from "../infra/tls-certificate-errors.js";
import { extractHttpResponseBody } from "./http-error-response.js";
import { CLAUDE_FIVE_HOUR_LIMIT_CODE } from "./provider-run-failure-shape.js";
export {
  captureApiRejection,
  type ApiRejection,
  isNonValidationStatus,
  parseApiErrorPayload,
} from "../../packages/ai/src/utils/provider-failure.js";
export {
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  extractProviderWrappedHttpStatus,
  parseApiErrorInfo,
  stripRetryTiming,
};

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

const DISPLAY_PROVIDER_HTTP_WRAPPER_RE =
  /^(?:[a-z][\w-]*(?:\s+[a-z][\w-]*){0,3}\s+)?api\s*error\s+http\s+(\d{3})\s*:\s*([\s\S]+)$/i;

function extractDisplayProviderHttpWrapper(raw: string): { code: number; rest: string } | null {
  return (
    extractProviderWrappedHttpStatus(raw) ??
    extractHttpStatusMatch(raw.match(DISPLAY_PROVIDER_HTTP_WRAPPER_RE))
  );
}

function parseDisplayCandidate(trimmed: string) {
  const withoutRetryAfter = stripRetryTiming(trimmed);
  const retryAfterSuffix = trimmed.slice(withoutRetryAfter.length);
  const leading = extractLeadingHttpStatus(withoutRetryAfter);
  const afterLeading = leading?.rest ?? withoutRetryAfter;
  const wrapped = afterLeading.startsWith("{")
    ? null
    : extractDisplayProviderHttpWrapper(afterLeading);
  const candidate = wrapped?.rest ?? afterLeading;
  const statusCode = leading?.code ?? wrapped?.code;
  const json = candidate.startsWith("{");
  const payload = json ? readDiagnostic(candidate) : undefined;
  return {
    withoutRetryAfter,
    retryAfterSuffix,
    leading,
    afterLeading,
    statusCode,
    json,
    payload,
  };
}

export function parseDisplayApiErrorInfo(raw?: string) {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return null;
  }
  const { withoutRetryAfter, retryAfterSuffix, statusCode, json, payload } =
    parseDisplayCandidate(trimmed);
  const info = json
    ? isErrorPayloadObject(payload)
      ? apiErrorInfo(payload, statusCode)
      : null
    : parseApiErrorInfo(withoutRetryAfter);
  return info ? { ...info, retryAfterSuffix } : null;
}

export function formatRawAssistantErrorForUi(raw?: string, code?: unknown, body?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return "LLM request failed with an unknown error.";
  }

  const { withoutRetryAfter, retryAfterSuffix, leading, afterLeading, statusCode, json, payload } =
    parseDisplayCandidate(trimmed);
  const gateway = json
    ? gatewayFailureFromPayload(payload, code, body, statusCode)
    : readGatewayCredentialFailure(withoutRetryAfter, code, statusCode, body);
  if (gateway) {
    return GATEWAY_CREDENTIAL_COPY[gateway];
  }

  if (trimmed === MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE) {
    return MALFORMED_STREAMING_FRAGMENT_USER_MESSAGE;
  }

  if (isGenericProviderInternalError(trimmed)) {
    return GENERIC_PROVIDER_INTERNAL_ERROR_USER_MESSAGE;
  }

  if (
    (!afterLeading.startsWith("{") || (leading && leading.code >= 500)) &&
    isCloudflareOrHtmlErrorPage(trimmed)
  ) {
    return "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
  }

  const info = json
    ? isErrorPayloadObject(payload)
      ? apiErrorInfo(payload, statusCode)
      : null
    : parseApiErrorInfo(withoutRetryAfter);
  if (info) {
    const prefix = info.httpCode ? `HTTP ${info.httpCode}` : "LLM error";
    if (info.message) {
      const type = info.type ? ` ${info.type}` : "";
      return `${prefix}${type}: ${info.message}${retryAfterSuffix}`;
    }
    const label = (info.type && info.type !== "error" ? info.type : undefined) ?? info.code;
    const detail = label ?? (info.httpCode === "429" ? "rate limit" : info.type);
    if (detail) {
      return `${prefix}: ${detail}${retryAfterSuffix}`;
    }
  }

  if (!afterLeading.startsWith("{")) {
    const httpMatch = extractSingleLineHttpStatus(trimmed);
    if (httpMatch && !httpMatch.rest.startsWith("{")) {
      return `HTTP ${httpMatch.code}: ${httpMatch.rest}`;
    }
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
