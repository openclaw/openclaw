import { matchesContextOverflowMessage } from "@openclaw/ai/internal/shared";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  hasRateLimitTpmHint,
  isContextOverflowErrorFromTables,
  isReasoningConstraintErrorMessage,
  isToolCallArgumentBufferExceededError,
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

  // Settle an unsatisfiable request size first: the TPM and rate-limit exclusions below would
  // otherwise claim the message on its rate-limit wording alone.
  if (isProviderRequestSizeCeilingError(errorMessage)) {
    return isContextOverflowErrorFromTables(errorMessage);
  }

  // Quota, billing, and reasoning failures can contain the same broad token-limit
  // wording; exclude them before consulting the overflow heuristic or provider.
  if (
    hasRateLimitTpmHint(errorMessage) ||
    isReasoningConstraintErrorMessage(errorMessage) ||
    isToolCallArgumentBufferExceededError(errorMessage) ||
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
      matchesContextOverflowMessage(errorMessage, "failover-hint"))
  );
}
