import type { FailoverReason } from "../agents/failover/signal.js";
import { readOperatorRefusalCause } from "../gateway/operator-refusal.js";

/** Runs that failed for different classified causes are separate failure streaks. */
export function cronFailureIdentity(error: unknown, reason?: FailoverReason): string {
  const refusal = readOperatorRefusalCause(error);
  if (refusal) {
    return `refusal:${refusal}`;
  }
  return reason && reason !== "unknown" ? `reason:${reason}` : "unclassified";
}
