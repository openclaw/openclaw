import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  recordContinuationEffectOutcome,
  recordContinuationEffectTimeoutBarrier,
  type ClaimContinuationEffectResult,
  type ContinuationEffectKind,
} from "./continuation-effect-ledger.js";
import { reenterApprovedPendingAction } from "./continuation-owner-decisions.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";

export type ContinuationTurnExecutionContext = {
  db: DatabaseSync;
  turnRunId: string;
  entryIds: readonly string[];
  rootEntryIds: readonly string[];
  frozenContextEntryIds?: readonly string[];
  pendingActionId?: string | null;
  existingInvocationKey?: string | null;
  invocationHandle?: { invocationKey?: string };
};

export type ContinuationRouteHint = {
  agentId?: string;
  sessionKey?: string;
  turnRunId?: string;
  env?: NodeJS.ProcessEnv;
};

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

const continuationTurnContextStorage = new AsyncLocalStorage<ContinuationTurnExecutionContext>();

/** @internal Directly tested; production calls via runWithAdoptedContinuationTurnContext. */
export function runWithContinuationTurnContext<T>(
  ctx: ContinuationTurnExecutionContext,
  fn: () => T,
): T {
  return continuationTurnContextStorage.run(ctx, fn);
}

export function getActiveContinuationTurnContext(): ContinuationTurnExecutionContext | undefined {
  return continuationTurnContextStorage.getStore();
}

function tryOpenExistingAgentDb(
  agentId: string | undefined,
  env?: NodeJS.ProcessEnv,
): DatabaseSync | undefined {
  if (!agentId) {
    return undefined;
  }
  const effectiveEnv = env ?? process.env;
  const dbPath = resolveOpenClawAgentSqlitePath({ agentId, env: effectiveEnv });
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }
  // SAFETY: SQLite continuation custody operates only on SQLite database connections.
  return openOpenClawAgentDatabase({ agentId, env: effectiveEnv }).db as DatabaseSync;
}

function resolveAdoptedContinuationTurnContext(
  hint: ContinuationRouteHint,
): ContinuationTurnExecutionContext | undefined {
  const db = tryOpenExistingAgentDb(hint.agentId, hint.env);
  if (!db) {
    return undefined;
  }
  if (hint.turnRunId) {
    const rows = db
      .prepare(
        `SELECT entry_id, root_entry_id
         FROM agent_delivery_adoptions
         WHERE execution_turn_run_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .all(hint.turnRunId) as Array<{ entry_id: string; root_entry_id: string }>;
    if (rows.length > 0) {
      const entryIds = rows.map((r) => r.entry_id);
      const rootEntryIds = rows.map((r) => r.root_entry_id);
      return {
        db,
        turnRunId: hint.turnRunId,
        entryIds,
        rootEntryIds,
        frozenContextEntryIds: entryIds,
      };
    }
  }
  return undefined;
}

function hasAdoptedEntryOrLiveInventoryWithoutContext(
  hint: ContinuationRouteHint | undefined,
): boolean {
  if (!hint) {
    return false;
  }
  const candidateAgentIds: string[] = [];
  if (hint.agentId) {
    candidateAgentIds.push(hint.agentId);
  } else {
    const effectiveEnv = hint.env ?? process.env;
    const samplePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: effectiveEnv });
    const agentsDir = path.dirname(path.dirname(path.dirname(samplePath)));
    if (fs.existsSync(agentsDir)) {
      for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidateAgentIds.push(entry.name);
        }
      }
    }
    if (candidateAgentIds.length === 0) {
      candidateAgentIds.push("main");
    }
  }
  for (const agentId of candidateAgentIds) {
    const db = tryOpenExistingAgentDb(agentId, hint.env);
    if (!db) {
      continue;
    }
    if (hint.turnRunId) {
      const byTurn = db
        .prepare(`SELECT 1 FROM agent_delivery_adoptions WHERE execution_turn_run_id = ? LIMIT 1`)
        .get(hint.turnRunId);
      if (byTurn) {
        return true;
      }
      const inv = db
        .prepare(
          `SELECT 1 FROM agent_turn_effect_inventory WHERE turn_run_id = ? AND sealed = 0 LIMIT 1`,
        )
        .get(hint.turnRunId);
      if (inv) {
        return true;
      }
    }
    if (hint.sessionKey) {
      const bySession = db
        .prepare(
          `SELECT 1 FROM agent_delivery_adoptions
           WHERE agent_id = ? AND session_key = ?
             AND dispatch_state IN ('not_sent', 'uncertain')
           LIMIT 1`,
        )
        .get(agentId, hint.sessionKey);
      if (bySession) {
        return true;
      }
    }
  }
  return false;
}

export function runWithAdoptedContinuationTurnContext<T>(
  hint: ContinuationRouteHint,
  fn: () => T,
): T {
  const existing = continuationTurnContextStorage.getStore();
  if (existing) {
    return fn();
  }
  const resolved = resolveAdoptedContinuationTurnContext(hint);
  if (!resolved) {
    return fn();
  }
  return continuationTurnContextStorage.run(resolved, fn);
}

export function claimActiveContinuationEffect(params: {
  effectKind: ContinuationEffectKind;
  conflictScopeKey: string;
  payload: unknown;
  egressIdempotencyKey?: string | null;
  invocationHandle?: { invocationKey?: string };
  routeHint?: ContinuationRouteHint;
  now?: number;
}): { opId: string; invocationKey: string; db: DatabaseSync } | undefined {
  const ctx = continuationTurnContextStorage.getStore();
  if (!ctx) {
    if (hasAdoptedEntryOrLiveInventoryWithoutContext(params.routeHint)) {
      throw new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
    }
    return undefined;
  }
  const payloadJson =
    typeof params.payload === "string" ? params.payload : JSON.stringify(params.payload ?? {});
  const payloadDigestSha256 = computeEffectPayloadDigest(payloadJson);
  const now = params.now ?? Date.now();

  // Proposal-first re-entry for the same live runner: if an identical frozen pending blocked action
  // exists for this exact (turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256)
  // (or caller explicitly supplied pendingActionId), route through reenterApprovedPendingAction!
  let resolvedPendingActionId = ctx.pendingActionId ?? null;
  if (!resolvedPendingActionId) {
    const matchedProposal = ctx.db
      .prepare(
        `SELECT pending_action_id
         FROM agent_pending_blocked_actions
         WHERE turn_run_id = ?
           AND effect_kind = ?
           AND conflict_scope_key = ?
           AND payload_digest_sha256 = ?
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(ctx.turnRunId, params.effectKind, params.conflictScopeKey, payloadDigestSha256) as
      | { pending_action_id: string }
      | undefined;
    if (matchedProposal) {
      resolvedPendingActionId = matchedProposal.pending_action_id;
    }
  }

  const result = resolvedPendingActionId
    ? reenterApprovedPendingAction(ctx.db, {
        pendingActionId: resolvedPendingActionId,
        expectedTurnRunId: ctx.turnRunId,
        rootEntryIds: ctx.rootEntryIds,
        now,
      })
    : claimContinuationEffectOperation(ctx.db, {
        turnRunId: ctx.turnRunId,
        entryIds: ctx.entryIds,
        rootEntryIds: ctx.rootEntryIds,
        frozenContextEntryIds: ctx.frozenContextEntryIds,
        effectKind: params.effectKind,
        conflictScopeKey: params.conflictScopeKey,
        payloadDigestSha256,
        payloadJson,
        egressIdempotencyKey: params.egressIdempotencyKey ?? null,
        existingInvocationKey:
          ctx.invocationHandle?.invocationKey ??
          params.invocationHandle?.invocationKey ??
          ctx.existingInvocationKey ??
          null,
        pendingActionId: null,
        now,
      });
  if (!result.admitted) {
    throw new ContinuationEffectBlockedError(result);
  }
  const activeHandle = ctx.invocationHandle ?? params.invocationHandle;
  if (activeHandle && !activeHandle.invocationKey) {
    activeHandle.invocationKey = result.invocationKey;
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

export function recordActiveContinuationTimeoutBarrier(
  claim: { opId: string; db: DatabaseSync } | undefined,
): { barrierSet: boolean } {
  if (!claim) {
    return { barrierSet: false };
  }
  return recordContinuationEffectTimeoutBarrier(claim.db, {
    opId: claim.opId,
    now: Date.now(),
  });
}

export function assertActiveContinuationTurnNotFenced(routeHint?: ContinuationRouteHint): void {
  const ctx = continuationTurnContextStorage.getStore();
  if (!ctx) {
    if (hasAdoptedEntryOrLiveInventoryWithoutContext(routeHint)) {
      throw new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
    }
    return;
  }
  const fenced = ctx.db
    .prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`)
    .get(ctx.turnRunId);
  if (fenced) {
    throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
  }
}
