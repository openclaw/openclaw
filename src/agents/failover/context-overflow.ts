import { matchesContextOverflowMessage } from "@openclaw/ai/internal/shared";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  hasRateLimitTpmHint,
  isContextOverflowErrorFromTables,
  isReasoningConstraintErrorMessage,
  looksLikeProviderContextOverflowCandidate,
} from "./context-overflow-tables.js";
import {
  isBillingErrorMessage,
  isProviderRequestSizeCeilingError,
  isRateLimitErrorMessage,
} from "./message-patterns.js";
import { classifyProviderPluginError } from "./provider-patterns.js";

export function isContextOverflowError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }
  if (isContextOverflowErrorFromTables(errorMessage)) {
    return true;
  }
  if (!looksLikeProviderContextOverflowCandidate(errorMessage)) {
    return false;
  }
  const classification = classifyProviderPluginError({ errorMessage });
  return (
    (typeof classification === "string" ? classification : classification?.reason) ===
    "context_overflow"
  );
}

export function isLikelyContextOverflowError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }

  if (isProviderRequestSizeCeilingError(errorMessage)) {
    return isContextOverflowErrorFromTables(errorMessage);
  }

  if (
    hasRateLimitTpmHint(errorMessage) ||
    isReasoningConstraintErrorMessage(errorMessage) ||
    isBillingErrorMessage(errorMessage) ||
    matchesContextOverflowMessage(errorMessage, "context-window-too-small") ||
    isRateLimitErrorMessage(errorMessage)
  ) {
    return false;
  }
  return (
    isContextOverflowError(errorMessage) ||
    (!normalizeLowercaseStringOrEmpty(errorMessage).includes("prompt template") &&
      !matchesContextOverflowMessage(errorMessage, "rate-limit-hint") &&
      matchesContextOverflowMessage(errorMessage, "failover-hint") &&
      !(
        matchesContextOverflowMessage(errorMessage, "request-body-too-large") &&
        /[0-9]\s*bytes?\b/i.test(errorMessage)
      ))
  );
}
