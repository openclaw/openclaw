import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { matchesContextOverflowMessage } from "../../../packages/ai/src/utils/overflow.js";
import { readTransportDiagnosticLabel } from "../../../packages/ai/src/utils/provider-error.js";
import {
  apiErrorInfo,
  independentHttpBody,
  isNonValidationStatus,
  namesRejectedField,
  readDiagnostic,
  readProviderFailure,
  type ProxyDiagnostic,
  REJECTED_LABEL,
  startsJsonDiagnostic,
  withoutRejectedInput,
} from "../../../packages/ai/src/utils/provider-failure.js";
import { inspectTlsCertificateError } from "../../infra/tls-certificate-errors.js";
import {
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  isGenericProviderInternalError,
  parseApiErrorInfo,
  readPrimaryApiErrorCode,
  stripRetryTiming,
} from "../../shared/assistant-error-format.js";
import { classifyOAuthRefreshFailure } from "../auth-profiles/oauth-refresh-failure.js";
import {
  isImageDimensionErrorMessage,
  isImageSizeError,
} from "../embedded-agent-helpers/image-errors.js";
import { isModelNotFoundErrorMessage } from "../live-model-errors.js";
import {
  classifyAuthWrappedTransientHttpStatusReason,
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
  isRequestBodyTooLarge,
  looksLikeProviderContextOverflowCandidate,
} from "./context-overflow-tables.js";
import {
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isModelLoadMemoryErrorMessage,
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
import { classificationSignal } from "./signal-details.js";
import type {
  FailoverClassification,
  FailoverReason,
  FailoverSignal,
  ProviderFailoverReason,
} from "./signal.js";
type ProviderErrorClassifier = (
  context: Omit<Parameters<typeof classifyProviderPluginError>[0], "providerPlugin">,
) => ProviderFailoverReason | null;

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

const PRIORITY_MESSAGE_CLASSIFIERS: ReadonlyArray<
  readonly [(raw: string, provider?: string) => boolean, FailoverReason]
> = [
  [isUnsupportedImageInputErrorMessage, "format"],
  [isClaudeCliAuthError, "auth"],
  [isSessionTranscriptValidationErrorMessage, "format"],
  [isCliSessionExpiredErrorMessage, "session_expired"],
  [isModelNotFoundErrorMessage, "model_not_found"],
  [isModelLoadMemoryErrorMessage, "route_unavailable"],
  [(raw) => /\bworkers_ai\b.*\bquota limit exceeded\b/i.test(raw), "rate_limit"],
  [(raw) => /\bmodelnotreadyexception\b/i.test(raw), "overloaded"],
  [(raw) => /model(?:_is)?_deactivated|model has been deactivated/i.test(raw), "model_not_found"],
];

const GENERAL_MESSAGE_CLASSIFIERS: ReadonlyArray<
  readonly [(raw: string) => boolean, FailoverReason]
> = [
  [isRateLimitErrorMessage, "rate_limit"],
  [isOverloadedErrorMessage, "overloaded"],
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
  status?: number,
  requestBodyTooLarge = false,
): FailoverClassification | null {
  if (isImageDimensionErrorMessage(raw) || isImageSizeError(raw)) {
    return null;
  }
  if (requestBodyTooLarge && /\b(?:unknown|unsupported) parameter\b/i.test(raw)) {
    return toReasonClassification("format");
  }
  const priorityReason = PRIORITY_MESSAGE_CLASSIFIERS.find(([matches]) =>
    matches(raw, provider),
  )?.[1];
  if (priorityReason) {
    return toReasonClassification(priorityReason);
  }
  if (isContextOverflowErrorFromTables(raw, status)) {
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
  const authWrappedTransientReason = classifyAuthWrappedTransientHttpStatusReason(raw);
  if (authWrappedTransientReason) {
    return toReasonClassification(authWrappedTransientReason);
  }
  if (isPeriodicUsageLimitErrorMessage(raw)) {
    return toReasonClassification(isBillingErrorMessage(raw) ? "billing" : "rate_limit");
  }
  const generalReason = GENERAL_MESSAGE_CLASSIFIERS.find(([matches]) => matches(raw))?.[1];
  if (generalReason) {
    return toPluginClassification(generalReason);
  }
  const apiErrorReason = classifyCoreFailoverReasonFromErrorType(
    parseApiErrorInfo(raw)?.type ?? errorType,
    requestBodyTooLarge,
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
  status: number | undefined,
  requestBodyTooLarge: boolean,
): FailoverClassification | null {
  for (const detail of details ?? []) {
    if (
      requestBodyTooLarge &&
      classifyFailoverReasonFromCode(parseApiErrorInfo(detail)?.code ?? detail) === "format"
    ) {
      return toReasonClassification("format");
    }
    const classification = classifyFailoverClassificationFromMessage(
      detail,
      provider,
      undefined,
      status,
      requestBodyTooLarge,
    );
    if (classification) {
      return classification;
    }
  }
  return null;
}
function mergeMessageAndDetailClassification(
  messageClassification: FailoverClassification | null,
  detailClassification: FailoverClassification | null,
): FailoverClassification | null {
  if (!messageClassification || !detailClassification) {
    return messageClassification ?? detailClassification;
  }
  if (messageClassification.kind === "context_overflow") {
    return messageClassification;
  }
  return detailClassification.kind === "context_overflow" ||
    (detailClassification.reason === "billing" && messageClassification.reason === "rate_limit") ||
    (detailClassification.reason === "route_unavailable" &&
      (messageClassification.reason === "server_error" ||
        messageClassification.reason === "timeout")) ||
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

function isServerFailure(reason: FailoverReason | null) {
  return reason === "server_error" || reason === "timeout" || reason === "overloaded";
}

// A masked code may have identified a parameter rejection. Keep independent
// outage prose, but do not promote its HTTP status alone into a retry.
function hasUnreadableLabel(label: string | undefined): boolean {
  return label !== undefined && readTransportDiagnosticLabel(label) === undefined;
}

function proxyDiagnosticReason(raw: string | ProxyDiagnostic, provider: string | undefined) {
  const text = typeof raw === "string" ? stripRetryTiming(raw) : "";
  const status =
    typeof raw === "string"
      ? extractErrorHttpStatus(text, "rejection")
      : raw.status === undefined
        ? undefined
        : { code: raw.status, rest: raw.message ?? "" };
  const body =
    typeof raw === "string" && status && status.code >= 500
      ? independentHttpBody(status.rest)
      : (status?.rest ?? text);
  const wrapper = typeof raw === "string" ? readDiagnostic(body) : raw;
  if (!wrapper && startsJsonDiagnostic(body)) {
    return null;
  }
  const info = wrapper ? apiErrorInfo(wrapper, status?.code, "independent") : undefined;
  const serverStatus = status && status.code >= 500 && status.code < 600 ? status : undefined;
  const prose = info ? (info.proxy ?? info).message : (serverStatus?.rest ?? text);
  const match = prose ? classifyFailoverClassificationFromMessage(prose, provider) : null;
  const reason = failoverReasonFromClassification(match);
  if (
    (typeof raw === "string" && !isNonValidationStatus(status?.code)) ||
    info?.proxy ||
    (typeof raw !== "string" && (hasUnreadableLabel(raw.code) || hasUnreadableLabel(raw.type)))
  ) {
    return reason;
  }
  const code = classifyFailoverReasonFromCode(info?.code);
  const type = classifyCoreFailoverReasonFromErrorType(info?.type, false);
  if (code || isServerFailure(type)) {
    return code ?? type;
  }
  if (status && !serverStatus) {
    return reason ?? type;
  }
  // Keep the independent HTTP status unless its own diagnostic confirms a
  // rejection. Generic labels and incidental wording can also describe outages.
  const label = prose && REJECTED_LABEL.exec(prose)?.[0];
  const field = typeof raw === "string" ? info?.param : raw.paramEvidence;
  if (
    !serverStatus ||
    (typeof raw !== "string" && raw.paramEvidence === "rejected") ||
    reason === "format" ||
    (label && namesRejectedField(label)) ||
    (type === "format" && (!prose || field))
  ) {
    return reason ?? classifyCoreFailoverReasonFromErrorType(info?.code, false) ?? type;
  }
  return failoverReasonFromClassification(
    classifyFailoverClassificationFromHttpStatus(
      serverStatus.code,
      prose,
      match,
      serverStatus.code,
      provider,
    ) ?? match,
  );
}

function classifySelectedProxyFailure(
  input: FailoverSignal,
  signal: FailoverSignal,
  rejectedInput: boolean,
  currentReason: FailoverReason | null,
  transportStatus: number,
): FailoverClassification | null {
  const captured = readProviderFailure(input, input.message ?? "");
  if (!rejectedInput && !captured?.proxy) {
    return null;
  }
  const selected = captured?.proxy
    ? { ...captured.rejection, proxy: captured.proxy }
    : [input.message, ...(input.details ?? [])]
        .map((text) => parseApiErrorInfo(text, "rejection"))
        .find((info) => info?.proxy);
  if (!selected?.proxy || selected.proxy.status < 500) {
    return null;
  }
  const text =
    selected.message && withoutRejectedInput(selected.message, { param: selected.param });
  if (!rejectedInput && text === selected.message) {
    return null;
  }
  // A field on the selected validation error confirms the existing format
  // decision. A generic wrapper type alone does not identify a bad parameter.
  if (
    currentReason === "format" &&
    selected.param &&
    classifyCoreFailoverReasonFromErrorType(selected.type, false) === "format"
  ) {
    return null;
  }
  const classification = text
    ? classifyFailoverClassificationFromMessage(text, signal.provider)
    : null;
  const echoedValue = !classification && text && text !== selected.message;
  const labels = [
    signal.code,
    signal.errorType,
    captured?.retryTimingResolved &&
    classifyFailoverReasonFromCode(selected.proxy.code) === "format"
      ? undefined
      : selected.proxy.code,
    captured?.retryTimingResolved &&
    classifyCoreFailoverReasonFromErrorType(selected.proxy.type, false) === "format"
      ? undefined
      : selected.proxy.type,
    selected.code,
    selected.type,
    ...(selected.additionalLabels ?? []),
  ];
  if (
    failoverReasonFromClassification(classification) === "format" ||
    labels.some((label) => classifyFailoverReasonFromCode(label) === "format")
  ) {
    return toReasonClassification("format");
  }
  if (isServerFailure(currentReason) && !echoedValue) {
    return null;
  }
  const diagnosticReason = (raw: string | ProxyDiagnostic) =>
    proxyDiagnosticReason(raw, signal.provider);
  // The transport prefixes the display message with its own status.
  // An HTTP status in another diagnostic belongs to that diagnostic.
  const message =
    signal.message && (extractErrorHttpStatus(signal.message)?.rest ?? signal.message);
  const wrapperReason =
    (message && diagnosticReason(message)) ??
    (selected.proxy.message && diagnosticReason(selected.proxy.message));
  if (wrapperReason === "format") {
    return toReasonClassification("format");
  }
  // An echoed value alone cannot override a separate connection failure,
  // timeout or overload.
  let outage: FailoverReason | null = null;
  if (echoedValue) {
    outage =
      wrapperReason && isServerFailure(wrapperReason)
        ? wrapperReason
        : ([...(selected.proxy.details ?? []), ...(signal.details ?? [])]
            .map(diagnosticReason)
            .find(isServerFailure) ??
          labels
            .map(
              (label) =>
                classifyFailoverReasonFromCode(label) ??
                classifyCoreFailoverReasonFromErrorType(label, false),
            )
            .find(isServerFailure) ??
          null);
    if (!outage) {
      return toReasonClassification("format");
    }
  }
  if (labels.some(hasUnreadableLabel)) {
    return null;
  }
  // The attempt identifies the rejection. Its status must not change whether
  // the transport timed out and can resume a settled tool turn.
  return classifyFailoverClassificationFromHttpStatus(
    transportStatus,
    signal.message,
    outage === "overloaded" ? toReasonClassification(outage) : null,
    signal.status,
    signal.provider,
  );
}

const STRUCTURED_RETRY_SCHEDULE = Symbol.for("openclaw.failover.structuredRetrySchedule");

const STRUCTURED_PROVIDER_FAILURE_REASONS = new Map<string, FailoverReason>([
  ["unavailable", "overloaded"],
  ["internal", "server_error"],
  ["deadline_exceeded", "timeout"],
  ["malformed_response", "timeout"],
  ["api_error", "server_error"],
  ["rate_limit_error", "rate_limit"],
]);

export function classifyFailoverSignalCore(
  input: FailoverSignal,
  classifyProviderError?: ProviderErrorClassifier,
): FailoverClassification | null {
  const { signal, rejectedInput } = classificationSignal(input);
  const prepared = input.message ? readProviderFailure(input, input.message) : undefined;
  if (signal.code === LOCAL_SERVICE_ERROR_CODE) {
    return { kind: "reason", reason: "route_unavailable", sameModelRetry: false };
  }
  if (resolveExecutionApprovalFailureMessage(signal.message)) {
    return null;
  }
  if (signal.errorType === "usage_limit_reached") {
    return { kind: "reason", reason: "rate_limit", sameModelRetry: false };
  }
  const inferredStatus = inferSignalStatus(signal);
  const explicitStatus = Number.isFinite(signal.status) ? signal.status : undefined;
  const requestBodyTooLarge =
    signal.message !== undefined && isRequestBodyTooLarge(signal.message, inferredStatus);
  const messageClassification = signal.message
    ? classifyFailoverClassificationFromMessage(
        signal.message,
        signal.provider,
        signal.errorType,
        inferredStatus,
        requestBodyTooLarge,
      )
    : null;
  const detailClassification = classifyFailoverDetailCandidates(
    signal.details,
    signal.provider,
    inferredStatus,
    requestBodyTooLarge,
  );
  const messageOrDetailClassification = mergeMessageAndDetailClassification(
    messageClassification,
    detailClassification,
  );
  // A coded overflow can also name its input field. Keep the existing
  // overflow classification unless the selected response explicitly rejects a parameter.
  if (
    prepared &&
    prepared.parameterRejected &&
    (normalizeLowercaseStringOrEmpty(signal.code) === "unknown_parameter" ||
      messageOrDetailClassification?.kind !== "context_overflow")
  ) {
    return { kind: "reason", reason: "format", sameModelRetry: false };
  }
  const errorTypeReason = classifyCoreFailoverReasonFromErrorType(
    signal.errorType,
    requestBodyTooLarge,
  );
  const errorTypeClassification = errorTypeReason ? toReasonClassification(errorTypeReason) : null;
  const responseErrorCode =
    signal.provider &&
    (inferredStatus === 400 || inferredStatus === undefined) &&
    (signal.code === "400" || signal.code === undefined)
      ? readPrimaryApiErrorCode(signal.message)
      : undefined;
  const providerHookStatus =
    explicitStatus ??
    (signal.provider && (inferredStatus === 401 || inferredStatus === 403 || inferredStatus === 429)
      ? inferredStatus
      : undefined);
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
    errorMessage: input.message ?? "",
    provider: signal.provider,
    status: providerHookStatus,
    code: signal.code,
    errorType: signal.errorType,
  };
  let corroboratedHookReason: FailoverReason | null = null;
  const classifyHookCandidate = (
    candidate: Parameters<ProviderErrorClassifier>[0],
    filtered: boolean,
  ): ProviderFailoverReason | null => {
    const result = classifyProviderError?.(candidate) ?? null;
    if (!result || !filtered) {
      return result;
    }
    // A provider can mark a schedule backed by its own structured descriptor.
    if (
      typeof result === "object" &&
      (candidate.code || candidate.errorType) &&
      Object.getOwnPropertyDescriptor(result, STRUCTURED_RETRY_SCHEDULE)?.value === true
    ) {
      return result;
    }
    const reason = typeof result === "string" ? result : result.reason;
    if (reason !== "rate_limit" && reason !== "context_overflow" && !isServerFailure(reason)) {
      return result;
    }
    if (
      classifyFailoverReasonFromCode(candidate.code) === reason ||
      classifyCoreFailoverReasonFromErrorType(candidate.errorType, requestBodyTooLarge) ===
        reason ||
      [candidate.code, candidate.errorType].some(
        (label) =>
          STRUCTURED_PROVIDER_FAILURE_REASONS.get(normalizeLowercaseStringOrEmpty(label)) ===
          reason,
      ) ||
      failoverReasonFromClassification(messageOrDetailClassification) === reason ||
      hasIndependentTransientMessage(signal.message, reason, signal.provider) ||
      signal.details?.some((detail) =>
        hasIndependentTransientMessage(detail, reason, signal.provider),
      )
    ) {
      corroboratedHookReason ??= reason;
    }
    return null;
  };
  const filteredMessage = input.message !== signal.message;
  const primaryContextOverflow =
    responseErrorCode !== undefined &&
    classifyProviderError?.({ ...context, responseErrorCode }) === "context_overflow";
  let providerPluginReason: ProviderFailoverReason | null = primaryContextOverflow
    ? "context_overflow"
    : null;
  if (!providerPluginReason && shouldConsultProviderPlugin) {
    providerPluginReason = classifyHookCandidate(context, filteredMessage);
    if (!providerPluginReason) {
      for (const detail of input.details ?? []) {
        providerPluginReason = classifyHookCandidate(
          { ...context, errorMessage: detail },
          !signal.details?.includes(detail),
        );
        if (providerPluginReason) {
          break;
        }
      }
    }
  }
  providerPluginReason ??= corroboratedHookReason;
  if (
    isRefusedProviderRoute(
      typeof providerPluginReason === "object" && providerPluginReason
        ? providerPluginReason.reason
        : providerPluginReason,
      signal,
    )
  ) {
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
    return classifyFailoverClassificationFromHttpStatus(
      inferredStatus,
      undefined,
      null,
      signal.status,
      signal.provider,
    );
  }
  const codeReason =
    classifyFailoverReasonFromCode(signal.code) ??
    classifyFailoverReasonFromCode(parseApiErrorInfo(signal.message)?.code);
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
  const reason = failoverReasonFromClassification(effectiveMessageClassification);
  if (
    !providerPluginReason &&
    codeReason !== "format" &&
    inferredStatus !== undefined &&
    inferredStatus >= 500 &&
    inferredStatus < 600 &&
    // The transport's 529 is authoritative even when a proxy echoes invalid input.
    inferredStatus !== 529 &&
    (!reason || reason === "format" || isServerFailure(reason))
  ) {
    const selected = classifySelectedProxyFailure(
      input,
      signal,
      rejectedInput,
      reason,
      inferredStatus,
    );
    if (selected) {
      return selected;
    }
  }
  const statusClassification = classifyFailoverClassificationFromHttpStatus(
    inferredStatus,
    signal.message,
    effectiveMessageClassification,
    signal.status,
    signal.provider,
    {
      preserveProviderSignalClassification: providerPluginReason !== null,
      details: signal.details,
    },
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
  return classification ?? (rejectedInput ? toReasonClassification("format") : null);
}
export function isCloudCodeAssistFormatError(raw: string): boolean {
  return !isImageDimensionErrorMessage(raw) && matchesFormatErrorPattern(raw);
}

const API_ERROR_TRANSIENT_SIGNALS_RE =
  /internal server error|overload|temporarily unavailable|service unavailable|unknown error|server error|bad gateway|gateway timeout|upstream error|backend error|try again later|temporarily.+unable|unexpected error/i;

function isJsonApiInternalServerError(raw: string): boolean {
  const value = normalizeLowercaseStringOrEmpty(raw);
  if (!value.includes('"type":"api_error"')) {
    return false;
  }
  if (isBillingErrorMessage(raw)) {
    return false;
  }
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
  return /\b(?:session (?:not found|does not exist|expired|invalid)|conversation (?:not found|does not exist|expired|invalid)|no conversation found|no previous sessions found for this project|no such session|invalid session|(?:session|conversation) id not found)\b/.test(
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
