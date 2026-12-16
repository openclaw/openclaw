import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  recordContinuationEffectOutcome,
  type ClaimContinuationEffectResult,
  type ContinuationEffectKind,
} from "./continuation-effect-ledger.js";

export type ContinuationTurnExecutionContext = {
  db: DatabaseSync;
  turnRunId: string;
  entryIds: readonly string[];
  rootEntryIds: readonly string[];
  frozenContextEntryIds?: readonly string[];
  pendingActionId?: string | null;
  existingInvocationKey?: string | null;
};

export class ContinuationEffectBlockedError extends Error {
  readonly reason: Extract<ClaimContinuationEffectResult, { admitted: false }>["reason"];
  readonly existingOpId?: string;
  readonly pendingActionId?: string;

  constructor(result: Extract<ClaimContinuationEffectResult, { admitted: false }>) {
    super(`Continuation effect blocked: ${result.reason}`);
    this.name = "ContinuationEffectBlockedError";
    this.reason = result.reason;
    this.existingOpId = result.existingOpId;
    this.pendingActionId = result.pendingActionId;
  }
}

const continuationTurnContextStorage = new AsyncLocalStorage<ContinuationTurnExecutionContext>();

export function runWithContinuationTurnContext<T>(
  ctx: ContinuationTurnExecutionContext,
  fn: () => T,
): T {
  return continuationTurnContextStorage.run(ctx, fn);
}

export function getActiveContinuationTurnContext(): ContinuationTurnExecutionContext | undefined {
  return continuationTurnContextStorage.getStore();
}

export function claimActiveContinuationEffect(params: {
  effectKind: ContinuationEffectKind;
  conflictScopeKey: string;
  payload: unknown;
  egressIdempotencyKey?: string | null;
  now?: number;
}): { opId: string; invocationKey: string; db: DatabaseSync } | undefined {
  const ctx = continuationTurnContextStorage.getStore();
  if (!ctx) {
    return undefined;
  }
  const payloadJson =
    typeof params.payload === "string" ? params.payload : JSON.stringify(params.payload ?? {});
  const result = claimContinuationEffectOperation(ctx.db, {
    turnRunId: ctx.turnRunId,
    entryIds: ctx.entryIds,
    rootEntryIds: ctx.rootEntryIds,
    frozenContextEntryIds: ctx.frozenContextEntryIds,
    effectKind: params.effectKind,
    conflictScopeKey: params.conflictScopeKey,
    payloadDigestSha256: computeEffectPayloadDigest(payloadJson),
    payloadJson,
    egressIdempotencyKey: params.egressIdempotencyKey ?? null,
    existingInvocationKey: ctx.existingInvocationKey ?? null,
    pendingActionId: ctx.pendingActionId ?? null,
    now: params.now ?? Date.now(),
  });
  if (!result.admitted) {
    throw new ContinuationEffectBlockedError(result);
  }
  return { opId: result.opId, invocationKey: result.invocationKey, db: ctx.db };
}

export function completeActiveContinuationEffect(
  claim: { opId: string; db: DatabaseSync } | undefined,
  outcome: "confirmed_succeeded" | "confirmed_failed",
): void {
  if (!claim) {
    return;
  }
  recordContinuationEffectOutcome(claim.db, {
    opId: claim.opId,
    outcome,
    now: Date.now(),
  });
}

export function assertActiveContinuationTurnNotFenced(): void {
  const ctx = continuationTurnContextStorage.getStore();
  if (!ctx) {
    return;
  }
  const fenced = ctx.db
    .prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`)
    .get(ctx.turnRunId);
  if (fenced) {
    throw new ContinuationEffectBlockedError({
      admitted: false,
      reason: "turn_fenced",
    });
  }
}
