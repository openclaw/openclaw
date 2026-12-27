import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { isTransientNetworkError } from "../../infra/retryable-network-errors.js";
import {
  extractLeadingHttpStatus,
  extractProviderWrappedHttpStatus,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import {
  extractAuthWrappedTransientHttpStatus,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isRateLimitErrorMessage,
  isTooManyConcurrentRequestsErrorMessage,
} from "./message-patterns.js";
import type {
  FailoverClassification,
  FailoverReason,
  FailoverSignal,
  ProviderFailoverReason,
} from "./signal.js";
const NO_BODY_HTTP_WRAPPER_RE =
  /^(?:no body(?: response)?|no response body|status code \(no body\))$/i;
const REDACTION_DESTROYED_BODY_RE =
  /^\[(?:(?:Malformed|Oversized) diagnostic JSON redacted|Unserializable)\]$/;
const PRESERVED_NOT_FOUND_OR_GONE_REASONS = new Set<FailoverReason | null>([
  "session_expired",
  "billing",
  "auth_permanent",
  "auth",
]);
function stripErrorPrefix(raw: string): string {
  return raw.replace(/^error:\s*/i, "").trim();
}
export function inferSignalStatus(signal: FailoverSignal): number | undefined {
  if (Number.isFinite(signal.status)) {
    return signal.status;
  }
  const message = stripErrorPrefix(signal.message?.trim() ?? "");
  return extractLeadingHttpStatus(message)?.code ?? extractProviderWrappedHttpStatus(message)?.code;
}
export function isRefusedProviderRoute(
  reason: FailoverReason | null | undefined,
  signal?: FailoverSignal,
): boolean {
  return (
    reason === "route_unavailable" &&
    signal?.code === "ECONNREFUSED" &&
    signal.errorType === "local_daemon_connection_refused" &&
    inferSignalStatus(signal) === undefined
  );
}

function isExplicitNoBodyHttpMessage(raw: string | undefined, status: number): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return false;
  }
  const candidate = stripErrorPrefix(trimmed);
  const leadingStatus = extractLeadingHttpStatus(candidate);
  return (
    (!leadingStatus || leadingStatus.code === status) &&
    NO_BODY_HTTP_WRAPPER_RE.test(leadingStatus?.rest ?? candidate)
  );
}
export function isUnclassifiedNoBodyHttpSignal(signal: FailoverSignal): boolean {
  const status = inferSignalStatus(signal);
  if (status !== 400 && status !== 422) {
    return false;
  }
  const message = signal.message?.trim();
  return !message || isExplicitNoBodyHttpMessage(message, status);
}
type PaymentRequiredFailoverReason = Extract<FailoverReason, "billing" | "rate_limit">;
const BILLING_402_HINTS = [
  "insufficient credits",
  "insufficient quota",
  "credit balance",
  "insufficient balance",
  "plans & billing",
  "add more credits",
  "top up",
] as const;
const BILLING_402_PLAN_HINTS = [
  "upgrade your plan",
  "upgrade plan",
  "current plan",
  "subscription",
] as const;
const PERIODIC_402_HINTS = ["daily", "weekly", "monthly"] as const;
const RETRYABLE_402_RETRY_HINTS = ["try again", "retry", "temporary", "cooldown"] as const;
const RETRYABLE_402_LIMIT_HINTS = ["usage limit", "rate limit", "organization usage"] as const;
const RETRYABLE_402_SCOPED_HINTS = ["organization", "workspace"] as const;
const RETRYABLE_402_SCOPED_RESULT_HINTS = [
  "billing period",
  "exceeded",
  "reached",
  "exhausted",
] as const;
const RAW_402_MARKER_RE =
  /["']?(?:status|code)["']?\s*[:=]\s*402\b|\bhttp\s*402\b|\berror(?:\s+code)?\s*[:=]?\s*402\b|\b(?:got|returned|received)\s+(?:a\s+)?402\b|^\s*402\s+(?:payment required\b|.*used up your points\b|no available asset for api access\b)/i;
const BARE_LEADING_402_RE = /^\s*402\b/i;
const LEADING_402_WRAPPER_RE =
  /^(?:error[:\s-]+)?(?:(?:http\s*)?402(?:\s+payment required)?|payment required)(?:[:\s-]+|$)/i;
function includesAnyHint(text: string, hints: readonly string[]): boolean {
  return hints.some((hint) => text.includes(hint));
}
function hasExplicit402BillingSignal(text: string): boolean {
  return (
    includesAnyHint(text, BILLING_402_HINTS) ||
    (includesAnyHint(text, BILLING_402_PLAN_HINTS) && text.includes("limit")) ||
    text.includes("billing hard limit") ||
    text.includes("hard limit reached") ||
    (text.includes("maximum allowed") && text.includes("limit"))
  );
}
function hasQuotaRefreshWindowSignal(text: string): boolean {
  return (
    text.includes("subscription quota limit") &&
    (text.includes("automatic quota refresh") || text.includes("rolling time window"))
  );
}
function hasRetryable402TransientSignal(text: string): boolean {
  const hasPeriodicHint = includesAnyHint(text, PERIODIC_402_HINTS);
  const hasSpendLimit = text.includes("spend limit") || text.includes("spending limit");
  const hasScopedHint = includesAnyHint(text, RETRYABLE_402_SCOPED_HINTS);
  return (
    (includesAnyHint(text, RETRYABLE_402_RETRY_HINTS) &&
      includesAnyHint(text, RETRYABLE_402_LIMIT_HINTS)) ||
    (hasPeriodicHint && (text.includes("usage limit") || hasSpendLimit)) ||
    (hasPeriodicHint && text.includes("limit") && text.includes("reset")) ||
    (hasScopedHint &&
      text.includes("limit") &&
      (hasSpendLimit || includesAnyHint(text, RETRYABLE_402_SCOPED_RESULT_HINTS)))
  );
}
function hasKnownBareLeading402Signal(text: string): boolean {
  return (
    hasQuotaRefreshWindowSignal(text) ||
    hasExplicit402BillingSignal(text) ||
    isRateLimitErrorMessage(text) ||
    hasRetryable402TransientSignal(text)
  );
}
function normalize402Message(raw: string): string {
  return (
    normalizeOptionalLowercaseString(raw)
      ?.replace(LEADING_402_WRAPPER_RE, "")
      .replace(/\bhttps?:\/\/[^\s<>"']+/g, " ")
      .trim() ?? ""
  );
}
function classify402Message(message: string): PaymentRequiredFailoverReason {
  const normalized = normalize402Message(message);
  if (!normalized) {
    return "billing";
  }
  if (hasQuotaRefreshWindowSignal(normalized)) {
    return "rate_limit";
  }
  if (hasExplicit402BillingSignal(normalized)) {
    return "billing";
  }
  if (isRateLimitErrorMessage(normalized) || hasRetryable402TransientSignal(normalized)) {
    return "rate_limit";
  }
  return "billing";
}
export function classifyFailoverReasonFrom402Text(
  raw: string,
): PaymentRequiredFailoverReason | null {
  if (RAW_402_MARKER_RE.test(raw)) {
    return classify402Message(raw);
  }
  if (!BARE_LEADING_402_RE.test(raw)) {
    return null;
  }
  const normalized = normalize402Message(raw);
  if (!normalized || !hasKnownBareLeading402Signal(normalized)) {
    return null;
  }
  return classify402Message(raw);
}
export function toReasonClassification(reason: FailoverReason): FailoverClassification {
  return { kind: "reason", reason };
}
export function toPluginClassification(
  classification: ProviderFailoverReason,
): FailoverClassification {
  const reason = typeof classification === "string" ? classification : classification.reason;
  return reason === "context_overflow"
    ? { kind: "context_overflow" }
    : typeof classification === "string"
      ? toReasonClassification(reason)
      : { kind: "reason", reason, retryDelaysMs: classification.retryDelaysMs };
}
export function failoverReasonFromClassification(
  classification: FailoverClassification | null,
): FailoverReason | null {
  if (!classification) {
    return null;
  }
  return classification.kind === "reason" ? classification.reason : "context_overflow";
}
export function classifyAuthWrappedTransientHttpStatusReason(
  raw: string | undefined,
): FailoverReason | null {
  const wrappedStatus = extractAuthWrappedTransientHttpStatus(raw);
  if (wrappedStatus === undefined) {
    return null;
  }
  if (wrappedStatus === 429) {
    return "rate_limit";
  }
  if (wrappedStatus === 503 || wrappedStatus === 529) {
    return "overloaded";
  }
  if (wrappedStatus === 504 || wrappedStatus === 522 || wrappedStatus === 524) {
    return "timeout";
  }
  return "server_error";
}
function classifyAuthWrappedTransientReason(raw: string | undefined): FailoverReason | null {
  return (
    classifyAuthWrappedTransientHttpStatusReason(raw) ??
    (isTooManyConcurrentRequestsErrorMessage(raw) ? "overloaded" : null)
  );
}
export function classifyFailoverClassificationFromHttpStatus(
  status: number | undefined,
  message: string | undefined,
  messageClassification: FailoverClassification | null,
  explicitStatus: number | undefined,
  provider?: string,
  opts?: { preserveProviderSignalClassification?: boolean; details?: readonly string[] },
): FailoverClassification | null {
  const messageReason = failoverReasonFromClassification(messageClassification);
  if (status === undefined || !Number.isFinite(status)) {
    return null;
  }
  if (status === 402) {
    if (!message) {
      return toReasonClassification("billing");
    }
    const leadingStatus = extractLeadingHttpStatus(message.trim());
    if (leadingStatus?.code === 402) {
      const reasonFrom402Text = classifyFailoverReasonFrom402Text(message);
      if (reasonFrom402Text) {
        return toReasonClassification(reasonFrom402Text);
      }
      return typeof explicitStatus === "number"
        ? toReasonClassification(classify402Message(message))
        : messageClassification;
    }
    return toReasonClassification(classify402Message(message));
  }
  if (status === 429) {
    if (
      opts?.preserveProviderSignalClassification &&
      (messageReason === "billing" ||
        messageReason === "rate_limit" ||
        messageReason === "route_unavailable")
    ) {
      return messageClassification;
    }
    if (messageReason === "billing" && !isAmbiguousGeneric429BalanceMessage(message ?? "")) {
      return toReasonClassification("billing");
    }
    if (message && isBilling429MessageForProvider(message, provider)) {
      return toReasonClassification("billing");
    }
    return toReasonClassification("rate_limit");
  }
  if (status === 401 || status === 403) {
    if (opts?.preserveProviderSignalClassification && messageClassification) {
      return messageClassification;
    }
    if (message && isAuthPermanentErrorMessage(message)) {
      return toReasonClassification("auth_permanent");
    }
    if (messageReason === "billing") {
      return toReasonClassification("billing");
    }
    const wrappedTransientReason =
      classifyAuthWrappedTransientReason(message) ??
      opts?.details?.reduce<FailoverReason | null>(
        (found, detail) => found ?? classifyAuthWrappedTransientReason(detail),
        null,
      ) ??
      null;
    if (wrappedTransientReason) {
      return toReasonClassification(wrappedTransientReason);
    }
    return toReasonClassification("auth");
  }
  if (status === 408) {
    return messageReason === "timeout" ? messageClassification : toReasonClassification("timeout");
  }
  if (status === 410) {
    if (
      PRESERVED_NOT_FOUND_OR_GONE_REASONS.has(messageReason) ||
      messageReason === "model_not_found" ||
      messageReason === "timeout"
    ) {
      return messageClassification;
    }
    return toReasonClassification("timeout");
  }
  if (messageClassification?.kind === "context_overflow") {
    return messageClassification;
  }
  if (status === 404) {
    if (PRESERVED_NOT_FOUND_OR_GONE_REASONS.has(messageReason) || messageReason === "format") {
      return messageClassification;
    }
    return toReasonClassification("model_not_found");
  }
  if (status === 529) {
    return messageReason === "overloaded"
      ? messageClassification
      : toReasonClassification("overloaded");
  }
  if (status === 499 || (status >= 500 && status < 600)) {
    if (
      messageReason === "overloaded" ||
      messageReason === "server_error" ||
      messageReason === "route_unavailable" ||
      (status >= 500 && messageReason === "format")
    ) {
      return messageClassification;
    }
    const reason =
      status === 499 || status === 504 || status === 522 || status === 524
        ? "timeout"
        : "server_error";
    return messageReason === reason ? messageClassification : toReasonClassification(reason);
  }
  if (status === 400 || status === 422) {
    if (
      messageClassification &&
      (messageReason !== "server_error" || opts?.preserveProviderSignalClassification)
    ) {
      return messageClassification;
    }
    const diagnostic = stripErrorPrefix(message?.trim() ?? "");
    const body = extractLeadingHttpStatus(diagnostic)?.rest ?? diagnostic;
    if (
      isUnclassifiedNoBodyHttpSignal({ status, message }) ||
      REDACTION_DESTROYED_BODY_RE.test(body.trim())
    ) {
      return null;
    }
    return toReasonClassification("format");
  }
  return null;
}
const FAILOVER_CODE_REASONS = new Map<string, FailoverReason>([
  ["OPENAI_ACCESS_PROGRAM_UNAVAILABLE", "format"],
  ["UNKNOWN_PARAMETER", "format"],
  ["RESOURCE_EXHAUSTED", "rate_limit"],
  ["RATE_LIMIT", "rate_limit"],
  ["RATE_LIMITED", "rate_limit"],
  ["RATE_LIMIT_EXCEEDED", "rate_limit"],
  ["TOO_MANY_REQUESTS", "rate_limit"],
  ["THROTTLED", "rate_limit"],
  ["THROTTLING", "rate_limit"],
  ["THROTTLINGEXCEPTION", "rate_limit"],
  ["THROTTLING_EXCEPTION", "rate_limit"],
  ["DEACTIVATED_WORKSPACE", "auth_permanent"],
  ["SELECTED_AUTH_PROFILE_UNAVAILABLE", "auth"],
  ["OVERLOADED", "overloaded"],
  ["OVERLOADED_ERROR", "overloaded"],
  ["EHOSTDOWN", "timeout"],
  ["ENETRESET", "timeout"],
  ["ERR_STREAM_PREMATURE_CLOSE", "timeout"],
]);
export function classifyFailoverReasonFromCode(raw: string | undefined): FailoverReason | null {
  const normalized = raw?.trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  return (
    FAILOVER_CODE_REASONS.get(normalized) ??
    (isTransientNetworkError({ code: normalized }) ? "timeout" : null)
  );
}
const FAILOVER_ERROR_TYPE_REASONS = new Map<string, FailoverReason>([
  ["invalid_request_error", "format"],
  ["server_error", "server_error"],
  ["upstream_error", "server_error"],
  ["overloaded_error", "overloaded"],
]);
const TEMPORARILY_UNAVAILABLE_CODE_RE = /temporarily[_ ]unavailable/i;
// Prose must use the spaced wording: an underscored identifier there can be an echoed parameter.
const TEMPORARILY_UNAVAILABLE_PROSE_RE = /temporarily unavailable/i;
function namesTemporaryOutage(fields: { code?: string; message?: string }): boolean {
  return (
    TEMPORARILY_UNAVAILABLE_CODE_RE.test(fields.code ?? "") ||
    TEMPORARILY_UNAVAILABLE_PROSE_RE.test(fields.message ?? "")
  );
}
function readDiagnosticFields(raw: string): { code?: string; message?: string } | undefined {
  const info = parseApiErrorInfo(raw);
  if (info) {
    return info;
  }
  const payload = safeParseJsonRecord(extractLeadingHttpStatus(raw)?.rest ?? raw);
  return (
    payload && {
      code: readStringField(payload, "code"),
      message: readStringField(payload, "message"),
    }
  );
}
// Whether a 5xx names a temporary outage in its code or message. Retry timing alone does not count:
// a gateway can attach it to a rejected request too, and that rejection must stay terminal (#140987).
// Unlabeled detail strings do not count either, because they include echoed parameter values.
export function hasTemporaryServerOutageEvidence(
  signal: FailoverSignal,
  status: number | undefined,
): boolean {
  return (
    status !== undefined &&
    status >= 500 &&
    status < 600 &&
    (namesTemporaryOutage({ code: signal.code }) ||
      namesTemporaryOutage(
        readDiagnosticFields(signal.message ?? "") ?? { message: signal.message },
      ) ||
      Boolean(
        signal.details?.some((detail) => namesTemporaryOutage(readDiagnosticFields(detail) ?? {})),
      ))
  );
}
export function classifyCoreFailoverReasonFromErrorType(
  raw: string | undefined,
  requestBodyTooLarge: boolean,
  temporaryServerOutage = false,
): FailoverReason | null {
  const normalized = normalizeOptionalLowercaseString(raw);
  if (requestBodyTooLarge && normalized === "invalid_request_error") {
    return null;
  }
  const reason = normalized ? (FAILOVER_ERROR_TYPE_REASONS.get(normalized) ?? null) : null;
  return temporaryServerOutage && reason === "format" ? null : reason;
}
function hasStructuredBilling429Signal(raw: string): boolean {
  if (hasBillingApiErrorType(raw)) {
    return true;
  }
  const leadingStatus = extractLeadingHttpStatus(raw.trim());
  return Boolean(leadingStatus?.rest && hasBillingApiErrorType(leadingStatus.rest));
}
function hasBillingApiErrorType(raw: string): boolean {
  const type = normalizeOptionalLowercaseString(parseApiErrorInfo(raw)?.type);
  if (!type) {
    return false;
  }
  return isBillingErrorMessage(type) || isBillingErrorMessage(type.replaceAll("_", " "));
}
function isAmbiguousGeneric429BalanceMessage(raw: string): boolean {
  return /\binsufficient\s+account\s+balance\b/i.test(raw) && !hasStructuredBilling429Signal(raw);
}
function isBilling429MessageForProvider(raw: string, provider: string | undefined): boolean {
  if (!isBillingErrorMessage(raw)) {
    return false;
  }
  const normalizedProvider = normalizeOptionalLowercaseString(provider) ?? "";
  return (
    ["xai", "moonshot", "kimi"].some((name) => normalizedProvider.includes(name)) ||
    !isAmbiguousGeneric429BalanceMessage(raw)
  );
}
const REPLAY_INVALID_RE =
  /\bprevious_response_id\b.*\b(?:invalid|unknown|not found|does not exist|expired|mismatch)\b|\btool_(?:use|call)\.(?:input|arguments)\b.*\b(?:missing|required)\b|\bincorrect role information\b|\broles must alternate\b|\binput item id does not belong to this connection\b/i;
const THINKING_SIGNATURE_ERROR_RE =
  /\b(?:invalid|expired)\b.*\bsignature\b|\bsignature\b.*\b(?:invalid|expired)\b/i;
export function isReplayInvalidErrorMessage(raw: string): boolean {
  return (
    REPLAY_INVALID_RE.test(raw) ||
    (/\bthinking\b/i.test(raw) && THINKING_SIGNATURE_ERROR_RE.test(raw))
  );
}
export function isGenericUnknownStreamErrorMessage(raw: string): boolean {
  return /^\s*an unknown error occurred\.?\s*$/i.test(raw);
}
export function isExactUnknownNoDetailsError(raw: string): boolean {
  return normalizeOptionalLowercaseString(raw) === "unknown error (no error details in response)";
}
export function isClaudeCliAuthError(raw: string, provider?: string): boolean {
  if (normalizeOptionalLowercaseString(provider) !== "claude-cli") {
    return false;
  }
  return /\bnot logged in\b\s*·\s*please run \/login\b|\bfailed to authenticate:\s*(?:oauth token revoked|oauth session expired and could not be refreshed|this login reached its time limit and cannot be renewed)\b/i.test(
    raw,
  );
}
export function isUnsupportedImageInputErrorMessage(raw: string | undefined): boolean {
  const normalized = normalizeOptionalLowercaseString(raw);
  if (!normalized) {
    return false;
  }
  return (
    /\bdoes not support image inputs?\b/.test(normalized) ||
    /\bunsupported image input\b/.test(normalized) ||
    (/\bno endpoints found\b/.test(normalized) && /\bsupport image input\b/.test(normalized))
  );
}
