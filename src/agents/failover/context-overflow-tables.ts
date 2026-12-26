import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { matchesContextOverflowMessage } from "../../../packages/ai/src/utils/overflow.js";
import {
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
} from "../../shared/assistant-error-format.js";
import { isProviderRequestSizeCeilingError, isRateLimitErrorMessage } from "./message-patterns.js";

const PROVIDER_CONTEXT_OVERFLOW_SIGNAL_RE =
  /\b(?:context|window|prompt|token|tokens|input|request|model)\b/i;
const PROVIDER_CONTEXT_OVERFLOW_ACTION_RE =
  /\b(?:too\s+(?:large|long|many)|exceed(?:s|ed|ing)?|overflow|limit|maximum|max)\b/i;

export function isRequestBodyTooLarge(message: string, status?: number): boolean {
  if (status !== undefined && status !== 413) {
    return false;
  }
  const parsed = extractErrorHttpStatus(message);
  return (
    (status ?? parsed?.code) === 413 &&
    matchesContextOverflowMessage(`413 ${parsed?.rest ?? message}`, "request-body-too-large")
  );
}

export function looksLikeProviderContextOverflowCandidate(errorMessage: string): boolean {
  return (
    !isRateLimitErrorMessage(errorMessage) &&
    PROVIDER_CONTEXT_OVERFLOW_SIGNAL_RE.test(errorMessage) &&
    PROVIDER_CONTEXT_OVERFLOW_ACTION_RE.test(errorMessage)
  );
}

export function isReasoningConstraintErrorMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = normalizeLowercaseStringOrEmpty(raw);
  return (
    lower.includes("reasoning is mandatory") ||
    lower.includes("reasoning is required") ||
    lower.includes("requires reasoning") ||
    (lower.includes("reasoning") && lower.includes("cannot be disabled"))
  );
}

export function hasRateLimitTpmHint(raw: string): boolean {
  return matchesContextOverflowMessage(raw, "tpm-rate-limit-hint");
}

function isOmlxPrefillMemoryPressureError(errorMessage: string): boolean {
  const providerIndex = errorMessage.search(/\bomlx\b/i);
  if (providerIndex < 0) {
    return false;
  }
  const providerMessage = errorMessage.slice(providerIndex, providerIndex + 180);
  return (
    /\bprefill\b/i.test(providerMessage) &&
    /\bmemory\s+guard\b/i.test(providerMessage) &&
    /\b(?:aborted|exceeded|rejected)\b/i.test(providerMessage)
  );
}

export function isContextOverflowErrorFromTables(errorMessage?: string, status?: number): boolean {
  if (!errorMessage) {
    return false;
  }
  if (
    (hasRateLimitTpmHint(errorMessage) && !isProviderRequestSizeCeilingError(errorMessage)) ||
    isReasoningConstraintErrorMessage(errorMessage)
  ) {
    return false;
  }

  if (isOmlxPrefillMemoryPressureError(errorMessage)) {
    const httpStatus = status ?? extractLeadingHttpStatus(errorMessage.trim())?.code;
    if (httpStatus === undefined || httpStatus === 200 || httpStatus === 400) {
      return true;
    }
  }

  return (
    matchesContextOverflowMessage(errorMessage, "failover-explicit") ||
    (looksLikeProviderContextOverflowCandidate(errorMessage) &&
      matchesContextOverflowMessage(errorMessage, "provider-fallback"))
  );
}
