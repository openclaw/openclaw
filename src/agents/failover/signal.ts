import { FAILOVER_REASONS as PROTOCOL_FAILOVER_REASONS } from "../../../packages/gateway-protocol/src/failover-reasons.js";

export const FAILOVER_REASONS = PROTOCOL_FAILOVER_REASONS;
export type FailoverReason = (typeof FAILOVER_REASONS)[number];

export function isTemporaryProviderFailure(reason: string | null | undefined): boolean {
  return reason === "overloaded" || reason === "server_error" || reason === "timeout";
}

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
  messageVerdict?: ProviderMessageVerdict;
};
export type ProviderMessageVerdict = {
  classification: FailoverClassification | null;
  transient: boolean;
  transportCopy?: string;
  retryAfterMs?: number;
};
export type FailoverClassification =
  | {
      kind: "reason";
      reason: FailoverReason;
      sameModelRetry?: false;
      retryDelaysMs?: readonly number[];
    }
  | {
      kind: "context_overflow";
    };
