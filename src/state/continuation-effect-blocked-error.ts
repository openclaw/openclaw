import type { ClaimContinuationEffectResult } from "./continuation-effect-ledger.js";

/** @internal Directly tested error reason union for ContinuationEffectBlockedError. */
export type ContinuationEffectBlockedReason =
  | Extract<ClaimContinuationEffectResult, { admitted: false }>["reason"]
  | "missing_continuation_context";

/** @internal Directly tested error thrown by claimActiveContinuationEffect / assertActiveContinuationTurnNotFenced. */
export class ContinuationEffectBlockedError extends Error {
  readonly reason: ContinuationEffectBlockedReason;
  readonly existingOpId?: string;
  readonly pendingActionId?: string;

  constructor(result: {
    reason: ContinuationEffectBlockedReason;
    existingOpId?: string;
    pendingActionId?: string;
  }) {
    super(`Continuation effect blocked: ${result.reason}`);
    this.name = "ContinuationEffectBlockedError";
    this.reason = result.reason;
    this.existingOpId = result.existingOpId;
    this.pendingActionId = result.pendingActionId;
  }
}
