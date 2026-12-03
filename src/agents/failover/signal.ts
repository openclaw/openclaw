import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FAILOVER_REASONS as PROTOCOL_FAILOVER_REASONS } from "../../../packages/gateway-protocol/src/failover-reasons.js";

/** Persisted and wire-visible failover reason codes. Spellings are frozen. */
// Retry accounting owners: per-attempt LLM retry — src/llm/utils/retry.ts.
// Per-run attempt/profile/model rotation — embedded-agent-runner/run/retry-budget.ts.
// Cross-run process probe throttle — model-fallback-cooldown.ts.
// Persisted auth-profile cooldowns — auth-profiles/usage.ts.
export const FAILOVER_REASONS = PROTOCOL_FAILOVER_REASONS;
export type FailoverReason = (typeof FAILOVER_REASONS)[number];
export type ProviderFailoverDecision =
  | FailoverReason
  | { reason: "route_unavailable"; sameModelRetry: true };
export function readProviderFailoverDecision(value: unknown): ProviderFailoverDecision | undefined {
  if (isRecord(value) && value.reason === "route_unavailable" && value.sameModelRetry === true) {
    return { reason: "route_unavailable", sameModelRetry: true };
  }
  return typeof value === "string"
    ? FAILOVER_REASONS.find((reason) => reason === value)
    : undefined;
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
      /** Explicit replay decision, separate from the reason used for copy and failover. */
      sameModelRetry?: boolean;
    }
  | {
      kind: "context_overflow";
    };
