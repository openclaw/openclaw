/** Classifies prepared error facts without resolving provider runtime. */
import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { matchesContextOverflowMessage } from "../../../packages/ai/src/utils/overflow.js";
import { inspectTlsCertificateError } from "../../infra/tls-certificate-errors.js";
import {
  extractLeadingHttpStatus,
  isGenericProviderInternalError,
  parseApiErrorInfo,
  readPrimaryApiErrorCode,
} from "../../shared/assistant-error-format.js";
import { classifyOAuthRefreshFailure } from "../auth-profiles/oauth-refresh-failure.js";
import {
  isImageDimensionErrorMessage,
  isImageSizeError,
} from "../embedded-agent-helpers/image-errors.js";
import { isModelNotFoundErrorMessage } from "../live-model-errors.js";
import {
  classifyCoreFailoverReasonFromErrorType,
  classifyFailoverClassificationFromHttpStatus,
  classifyFailoverReasonFrom402Text,
  classifyFailoverReasonFromCode,
  failoverReasonFromClassification,
  inferSignalStatus,
  isRefusedProviderRoute,
  isClaudeCliAuthError,
  isExactUnknownNoDetailsError,
  isGenericUnknownStreamErrorMessage,
  isReplayInvalidErrorMessage,
  isUnsupportedImageInputErrorMessage,
  toPluginClassification,
  toReasonClassification,
} from "./classification-rules.js";
import {
  isContextOverflowErrorFromTables,
  looksLikeProviderContextOverflowCandidate,
} from "./context-overflow-tables.js";
import {
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isOverloadedErrorMessage,
  isPeriodicUsageLimitErrorMessage,
  isProviderCompletedErrorFinishReasonMessage,
  isRateLimitErrorMessage,
  isServerErrorMessage,
  isSessionTranscriptValidationErrorMessage,
  isTimeoutErrorMessage,
  matchesFormatErrorPattern,
  resolveExecutionApprovalFailureMessage,
} from "./message-patterns.js";
import type { classifyProviderPluginError } from "./provider-patterns.js";
import type { FailoverClassification, FailoverReason, FailoverSignal } from "./signal.js";
type ProviderErrorClassifier = (
  context: Omit<Parameters<typeof classifyProviderPluginError>[0], "providerPlugin">,
) => FailoverReason | null;

const HTML_BODY_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const HTML_CLOSE_RE = /<\/html>/i;
function isHtmlErrorResponse(raw: string): boolean {
  const candidate = raw
    .trim()
    .replace(/^error:\s*/i, "")
    .trim();
  const rest = extractLeadingHttpStatus(candidate)?.rest ?? candidate;
  return HTML_BODY_RE.test(rest) && HTML_CLOSE_RE.test(rest);
}

// Ordered exceptions precede the generic message tables.
const PRIORITY_MESSAGE_CLASSIFIERS: ReadonlyArray<
  readonly [(raw: string, provider?: string) => boolean, FailoverReason]
> = [
  [isUnsupportedImageInputErrorMessage, "format"],
  [isClaudeCliAuthError, "auth"],
  [isSessionTranscriptValidationErrorMessage, "format"],
  [isCliSessionExpiredErrorMessage, "session_expired"],
  [isModelNotFoundErrorMessage, "model_not_found"],
  [(raw) => /\bworkers_ai\b.*\bquota limit exceeded\b/i.test(raw), "rate_limit"],
  [(raw) => /\bmodelnotreadyexception\b/i.test(raw), "overloaded"],
  // Groq does not currently ship a bundled provider hook.
  [(raw) => /model(?:_is)?_deactivated|model has been deactivated/i.test(raw), "model_not_found"],
];

const GENERAL_MESSAGE_CLASSIFIERS: ReadonlyArray<
  readonly [(raw: string) => boolean, FailoverReason]
> = [
  [isRateLimitErrorMessage, "rate_limit"],
  [isOverloadedErrorMessage, "overloaded"],
  // A provider-completed error is not a hang; preserve server-error copy and failover.
  [isProviderCompletedErrorFinishReasonMessage, "server_error"],
  [
    (raw) =>
      isStructuredServerErrorMessage(raw) &&
      !isBillingErrorMessage(raw) &&
      !isAuthPermanentErrorMessage(raw) &&
      !isAuthErrorMessage(raw),
    "server_error",
  ],
  [isGenericProviderInternalError, "timeout"],
  // Auth precedes broad api_error matching, which can also wrap invalid credentials.
  [(raw) => Boolean(classifyOAuthRefreshFailure(raw)?.reason), "auth_permanent"],
  [isAuthPermanentErrorMessage, "auth_permanent"],
  [isAuthErrorMessage, "auth"],
  [
    (raw) =>
      isGenericUnknownStreamErrorMessage(raw) ||
      isServerErrorMessage(raw) ||
      isJsonApiInternalServerError(raw),
    "timeout",
  ],
  [isCloudCodeAssistFormatError, "format"],
  [isExactUnknownNoDetailsError, "no_error_details"],
  [isTimeoutErrorMessage, "timeout"],
  [(raw) => matchesContextOverflowMessage(raw, "assistant-error"), "context_overflow"],
];
function isTransportHtmlErrorStatus(status: number | undefined): boolean {
  return (
    status === 408 || status === 499 || (status !== undefined && status >= 500 && status < 600)
  );
}
function classifyFailoverClassificationFromMessage(
  raw: string,
  provider?: string,
  errorType?: string,
): FailoverClassification | null {
  if (isImageDimensionErrorMessage(raw) || isImageSizeError(raw)) {
    return null;
  }
  const priorityReason = PRIORITY_MESSAGE_CLASSIFIERS.find(([matches]) =>
    matches(raw, provider),
  )?.[1];
  if (priorityReason) {
    return toReasonClassification(priorityReason);
  }
  if (isContextOverflowErrorFromTables(raw)) {
    return { kind: "context_overflow" };
  }
  if (isReplayInvalidErrorMessage(raw)) {
    return toReasonClassification("format");
  }
  const reasonFrom402Text = classifyFailoverReasonFrom402Text(raw);
  if (reasonFrom402Text) {
    return toReasonClassification(reasonFrom402Text);
  }
  const leadingStatus = extractLeadingHttpStatus(raw.trim());
  if (leadingStatus?.code !== 429 && isBillingErrorMessage(raw)) {
    return toReasonClassification("billing");
  }
  if (isPeriodicUsageLimitErrorMessage(raw)) {
    return toReasonClassification(isBillingErrorMessage(raw) ? "billing" : "rate_limit");
  }
  const generalReason = GENERAL_MESSAGE_CLASSIFIERS.find(([matches]) => matches(raw))?.[1];
  if (generalReason) {
    return toPluginClassification(generalReason);
  }
  // Inspect raw and SDK-preserved types before the generic HTTP fallback, but
  // after more-specific text so invalid-request wrappers cannot hide an outage.
  const apiErrorReason = classifyCoreFailoverReasonFromErrorType(
    parseApiErrorInfo(raw)?.type ?? errorType,
  );
  if (apiErrorReason) {
    return toReasonClassification(apiErrorReason);
  }
  return classifyFailoverClassificationFromHttpStatus(
    inferSignalStatus({ message: raw }),
    raw,
    null,
    undefined,
    provider,
  );
}
function classifyFailoverDetailCandidates(
  details: readonly string[] | undefined,
  provider: string | undefined,
): FailoverClassification | null {
  for (const detail of details ?? []) {
    const classification = classifyFailoverClassificationFromMessage(detail, provider);
    if (classification) {
      return classification;
    }
  }
  return null;
}
const MINUTE_WINDOW_RE = /\b(?:tpm|rpm)\b/i;

function isAmbiguousQuotaDetail(detail: string, message: string): boolean {
  if (detail.trim().toLowerCase() === "insufficient_quota") {
    return true;
  }
  const payload = safeParseJsonRecord(detail);
  if (
    !payload ||
    Object.keys(payload).length !== 3 ||
    !["code", "message", "type"].every((key) => Object.hasOwn(payload, key)) ||
    normalizeOptionalLowercaseString(payload.code) !== "insufficient_quota" ||
    normalizeOptionalLowercaseString(payload.type) !== "rate_limit_error" ||
    typeof payload.message !== "string"
  ) {
    return false;
  }
  const payloadMessage = payload.message.trim();
  return (
    MINUTE_WINDOW_RE.test(payloadMessage) &&
    isRateLimitErrorMessage(payloadMessage) &&
    message.toLowerCase().includes(payloadMessage.toLowerCase())
  );
}

function isTypedMinuteWindowQuotaRateLimit(
  signal: FailoverSignal,
  status: number | undefined,
): boolean {
  const message = signal.message;
  if (
    status !== 429 ||
    normalizeOptionalLowercaseString(signal.code) !== "insufficient_quota" ||
    normalizeOptionalLowercaseString(signal.errorType) !== "rate_limit_error" ||
    !message ||
    !MINUTE_WINDOW_RE.test(message) ||
    !isRateLimitErrorMessage(message)
  ) {
    return false;
  }
  // The quota code is ambiguous here; independent balance evidence must still win.
  return !signal.details?.some(
    (detail) => isBillingErrorMessage(detail) && !isAmbiguousQuotaDetail(detail, message),
  );
}

function mergeMessageAndDetailClassification(
  messageClassification: FailoverClassification | null,
  detailClassification: FailoverClassification | null,
  preferTypedMinuteWindowRateLimit = false,
): FailoverClassification | null {
  if (!messageClassification || !detailClassification) {
    return messageClassification ?? detailClassification;
  }
  if (messageClassification.kind === "context_overflow") {
    return messageClassification;
  }
  return detailClassification.kind === "context_overflow" ||
    (detailClassification.reason === "billing" &&
      messageClassification.reason === "rate_limit" &&
      !preferTypedMinuteWindowRateLimit) ||
    messageClassification.reason === "format"
    ? detailClassification
    : messageClassification;
}

function hasIndependentTransientMessage(
  raw: string | undefined,
  reason: FailoverReason,
  provider: string | undefined,
): boolean {
  const text = raw && (extractLeadingHttpStatus(raw)?.rest ?? raw);
  const info = parseApiErrorInfo(text);
  const payload = !info && text ? safeParseJsonRecord(text) : null;
  const prose = info
    ? info.message
    : payload
      ? typeof payload.message === "string"
        ? payload.message
        : undefined
      : text;
  return Boolean(
    prose &&
    classifyFailoverReasonFromCode(prose) !== reason &&
    failoverReasonFromClassification(classifyFailoverClassificationFromMessage(prose, provider)) ===
      reason,
  );
}

export function classifyFailoverSignalCore(
  signal: FailoverSignal,
  classifyProviderError?: ProviderErrorClassifier,
): FailoverClassification | null {
  if (signal.code === LOCAL_SERVICE_ERROR_CODE) {
    // The local provider needs setup/recovery; another configured route may work.
    return { kind: "reason", reason: "route_unavailable", sameModelRetry: false };
  }
  if (resolveExecutionApprovalFailureMessage(signal.message)) {
    return null;
  }
  const inferredStatus = inferSignalStatus(signal);
  const explicitStatus = Number.isFinite(signal.status) ? signal.status : undefined;
  const messageClassification = signal.message
    ? classifyFailoverClassificationFromMessage(signal.message, signal.provider, signal.errorType)
    : null;
  const detailClassification = classifyFailoverDetailCandidates(signal.details, signal.provider);
  const messageOrDetailClassification = mergeMessageAndDetailClassification(
    messageClassification,
    detailClassification,
    isTypedMinuteWindowQuotaRateLimit(signal, inferredStatus),
  );
  const errorTypeReason = classifyCoreFailoverReasonFromErrorType(signal.errorType);
  const errorTypeClassification = errorTypeReason ? toReasonClassification(errorTypeReason) : null;
  // A scoped owner may inspect the primary envelope when its transport has
  // no vendor code. Keep this distinct from code and untrusted body details.
  const responseErrorCode =
    signal.provider &&
    (inferredStatus === 400 || inferredStatus === undefined) &&
    (signal.code === "400" || signal.code === undefined)
      ? readPrimaryApiErrorCode(signal.message)
      : undefined;
  // Provider-attributed 401/403/429 text is ambiguous enough to consult only the
  // scoped owner hook. Passing the inferred status also fences unresolved ids
  // from the descriptor-free broad scan in provider-runtime.
  const providerHookStatus =
    explicitStatus ??
    (signal.provider && (inferredStatus === 401 || inferredStatus === 403 || inferredStatus === 429)
      ? inferredStatus
      : undefined);
  // Pure table matches are also the cheap runtime-load gate. Structured,
  // context-shaped, and otherwise-unclassified signals still consult the
  // provider once; its result remains authoritative over the prepared tables.
  const hasProviderHookSignal = Boolean(
    signal.message || signal.code || signal.errorType || inferredStatus !== undefined,
  );
  const hasStructuredDescriptor =
    providerHookStatus !== undefined || signal.code !== undefined || signal.errorType !== undefined;
  const hasContextCandidate = Boolean(
    signal.message && looksLikeProviderContextOverflowCandidate(signal.message),
  );
  const shouldConsultProviderPlugin =
    hasProviderHookSignal &&
    (hasStructuredDescriptor || hasContextCandidate || !messageClassification);
  const context = {
    errorMessage: signal.message ?? "",
    provider: signal.provider,
    status: providerHookStatus,
    code: signal.code,
    errorType: signal.errorType,
  };
  // Only the opt-in matcher sees the primary envelope. Do not widen the
  // admission gate or change arguments for other failover hooks.
  let providerPluginReason =
    responseErrorCode === undefined
      ? null
      : (classifyProviderError?.({ ...context, responseErrorCode }) ?? null);
  if (!providerPluginReason && shouldConsultProviderPlugin) {
    providerPluginReason = classifyProviderError?.(context) ?? null;
    // Native transports can keep provider prose only in the bounded body
    // details. Let the same owner interpret it before generic HTTP policy.
    if (!providerPluginReason) {
      for (const detail of signal.details ?? []) {
        providerPluginReason =
          classifyProviderError?.({ ...context, errorMessage: detail }) ?? null;
        if (providerPluginReason) {
          break;
        }
      }
    }
  }
  if (isRefusedProviderRoute(providerPluginReason, signal)) {
    return toReasonClassification("route_unavailable");
  }
  const tlsCertificateError = inspectTlsCertificateError(signal);
  if (!providerPluginReason && tlsCertificateError && inferredStatus === undefined) {
    return toReasonClassification("tls_certificate");
  }
  if (
    !providerPluginReason &&
    signal.message &&
    isTransportHtmlErrorStatus(inferredStatus) &&
    isHtmlErrorResponse(signal.message)
  ) {
    // CDN page text is not a provider signal; classify its HTTP status through the shared owner.
    return classifyFailoverClassificationFromHttpStatus(
      inferredStatus,
      undefined,
      null,
      signal.status,
      signal.provider,
    );
  }
  // Message/detail semantics stay ahead of generic structured types so an
  // invalid-request wrapper cannot hide billing, context, or provider policy.
  const codeReason =
    classifyFailoverReasonFromCode(signal.code) ??
    classifyFailoverReasonFromCode(parseApiErrorInfo(signal.message)?.code);
  // A validation code identifies the rejected operation; arbitrary parameter
  // text must not turn it into an unrelated failure through message matching.
  const effectiveMessageClassification = providerPluginReason
    ? toPluginClassification(providerPluginReason)
    : codeReason === "format"
      ? toReasonClassification("format")
      : mergeMessageAndDetailClassification(
          messageOrDetailClassification ?? errorTypeClassification,
          codeReason ? toReasonClassification(codeReason) : null,
        );
  if (codeReason === "auth_permanent") {
    return toReasonClassification(codeReason);
  }
  const statusClassification = classifyFailoverClassificationFromHttpStatus(
    inferredStatus,
    signal.message,
    effectiveMessageClassification,
    signal.status,
    signal.provider,
    { preserveProviderSignalClassification: providerPluginReason !== null },
  );
  const classification =
    statusClassification ??
    (codeReason ? toReasonClassification(codeReason) : effectiveMessageClassification);
  if (
    !providerPluginReason &&
    inferredStatus !== undefined &&
    inferredStatus >= 400 &&
    inferredStatus < 500 &&
    inferredStatus !== 408 &&
    inferredStatus !== 409 &&
    inferredStatus !== 410 &&
    inferredStatus !== 429 &&
    inferredStatus !== 499 &&
    classification?.kind === "reason" &&
    classification.reason === codeReason &&
    (codeReason === "rate_limit" || codeReason === "overloaded" || codeReason === "timeout")
  ) {
    // Inspect prose, not the JSON code that supplied the presentation reason.
    // Bedrock throttling text and provider-owned decisions remain retryable.
    const info = parseApiErrorInfo(signal.message);
    const hasTransientProse =
      hasIndependentTransientMessage(signal.message, codeReason, signal.provider) ||
      signal.details?.some((detail) =>
        hasIndependentTransientMessage(detail, codeReason, signal.provider),
      );
    if (!hasTransientProse && !/^throttling_?exception$/i.test(signal.code ?? info?.code ?? "")) {
      return { ...classification, sameModelRetry: false };
    }
  }
  return classification;
}
export function isCloudCodeAssistFormatError(raw: string): boolean {
  return !isImageDimensionErrorMessage(raw) && matchesFormatErrorPattern(raw);
}

// Transient signal patterns for api_error payloads. Only treat an api_error as
// retryable when the message text itself indicates a transient server issue.
// Non-transient api_error payloads (context overflow, validation/schema errors)
// must NOT be classified as timeout.
const API_ERROR_TRANSIENT_SIGNALS_RE =
  /internal server error|overload|temporarily unavailable|service unavailable|unknown error|server error|bad gateway|gateway timeout|upstream error|backend error|try again later|temporarily.+unable|unexpected error/i;

function isJsonApiInternalServerError(raw: string): boolean {
  const value = normalizeLowercaseStringOrEmpty(raw);
  // Providers wrap transient 5xx errors in JSON payloads like:
  // {"type":"error","error":{"type":"api_error","message":"Internal server error"}}
  // Non-standard providers (e.g. MiniMax) may use different message text:
  // {"type":"api_error","message":"unknown error, 520 (1000)"}
  if (!value.includes('"type":"api_error"')) {
    return false;
  }
  // Leading 429 wrappers defer billing classification to the HTTP policy below.
  if (isBillingErrorMessage(raw)) {
    return false;
  }
  // Only match when the message contains a transient signal. api_error payloads
  // with non-transient messages (e.g. context overflow, schema validation) should
  // fall through to more specific classifiers or remain unclassified.
  return API_ERROR_TRANSIENT_SIGNALS_RE.test(raw);
}

function isStructuredServerErrorMessage(raw: string): boolean {
  const parsedType = normalizeOptionalLowercaseString(parseApiErrorInfo(raw)?.type);
  if (parsedType === "server_error" || parsedType === "upstream_error") {
    return true;
  }
  const value = normalizeLowercaseStringOrEmpty(raw);
  return (
    value.includes('"type":"server_error"') ||
    value.includes('"code":"server_error"') ||
    value.includes('"type":"upstream_error"') ||
    value.includes('"code":"upstream_error"')
  );
}

function isCliSessionExpiredErrorMessage(raw: string): boolean {
  return /\b(?:session (?:not found|does not exist|expired|invalid)|conversation (?:not found|does not exist|expired|invalid)|no conversation found|no such session|invalid session|(?:session|conversation) id not found)\b/.test(
    normalizeLowercaseStringOrEmpty(raw),
  );
}

export function classifyFailoverReasonCore(
  raw: string,
  opts?: { provider?: string },
  classifyProviderError?: ProviderErrorClassifier,
): FailoverReason | null {
  return failoverReasonFromClassification(
    classifyFailoverSignalCore({ message: raw, provider: opts?.provider }, classifyProviderError),
  );
}
