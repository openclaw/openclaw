import { FAILOVER_REASONS as PROTOCOL_FAILOVER_REASONS } from "../../../packages/gateway-protocol/src/failover-reasons.js";

/** Persisted and wire-visible failover reason codes. Spellings are frozen. */
// Retry accounting owners: per-attempt LLM retry — src/llm/utils/retry.ts.
// Per-run attempt/profile/model rotation — embedded-agent-runner/run/retry-budget.ts.
// Cross-run process probe throttle — model-fallback-cooldown.ts.
// Persisted auth-profile cooldowns — auth-profiles/usage.ts.
export const FAILOVER_REASONS = PROTOCOL_FAILOVER_REASONS;
export type FailoverReason = (typeof FAILOVER_REASONS)[number];
export type ProviderFailoverReason =
  | FailoverReason
  | { reason: FailoverReason; retryDelaysMs?: readonly number[] };

function isFailoverReason(value: unknown): value is FailoverReason {
  return typeof value === "string" && FAILOVER_REASONS.some((reason) => reason === value);
}

export function normalizeProviderFailoverReason(
  value: unknown,
): ProviderFailoverReason | undefined {
  if (isFailoverReason(value)) {
    return value;
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("reason" in value) ||
    !isFailoverReason(value.reason)
  ) {
    return undefined;
  }
  if ("retryDelaysMs" in value && value.retryDelaysMs !== undefined) {
    if (!Array.isArray(value.retryDelaysMs)) {
      return undefined;
    }
    for (const delay of value.retryDelaysMs) {
      if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
        return undefined;
      }
    }
  }
  // SAFETY: The reason and every optional retry delay were validated above; preserve the plugin result.
  return value as { reason: FailoverReason; retryDelaysMs?: readonly number[] };
}
export type FailoverSignal = {
  status?: number;
  retryAfterMs?: number;
  code?: string;
  errorType?: string;
  message?: string;
  provider?: string;
  details?: readonly string[];
};
export type FailoverClassification =
  | {
      kind: "reason";
      reason: FailoverReason;
      /** A provider code can inform copy/failover without making a rejected request replayable. */
      sameModelRetry?: false;
      retryDelaysMs?: readonly number[];
    }
  | {
      kind: "context_overflow";
    };
