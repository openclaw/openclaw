import crypto from "node:crypto";
import { resolveFreshSessionTotalTokens } from "./types.js";
import type { SessionEntry, SessionGoal, SessionGoalStatus } from "./types.js";

export class SessionGoalTransitionError extends Error {
  override name = "SessionGoalTransitionError";
}

/** Why an explicit wait was refused; every code fails loudly, none is a silent no-op. */
export type SessionGoalWaitRejection =
  | "goal-not-found"
  | "goal-not-active"
  // Exactly one wait exists per goal: a stored wait is refused a second one until
  // it is cleared (a user turn, update_goal, an operator pause/complete/block,
  // /goal resume, or its own wake), so no two waits can ever be concurrent.
  | "goal-wait-already-armed"
  | "same-reason"
  | "count-budget"
  | "time-budget";

export class SessionGoalWaitRejectionError extends Error {
  override name = "SessionGoalWaitRejectionError";
  constructor(
    readonly code: SessionGoalWaitRejection,
    message: string,
  ) {
    super(message);
  }
}

function normalizeTokenCount(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function resolveEntryFreshTotalTokens(
  entry: Pick<SessionEntry, "totalTokens" | "totalTokensFresh" | "totalTokensVersion">,
): number | undefined {
  return normalizeTokenCount(resolveFreshSessionTotalTokens(entry));
}

function normalizeTokenBudget(value: number | undefined): number | undefined {
  const normalized = normalizeTokenCount(value);
  return normalized && normalized > 0 ? normalized : undefined;
}

export function accountSessionGoalUsage(
  entry: Pick<SessionEntry, "goal" | "totalTokens" | "totalTokensFresh" | "totalTokensVersion">,
  now: number,
  options?: { adoptFreshBaseline?: boolean },
): SessionGoal | undefined {
  const goal = entry.goal;
  if (!goal) {
    return undefined;
  }
  const totalTokens = resolveEntryFreshTotalTokens(entry);
  const hasFreshStart = goal.tokenStartFresh !== false;
  // Old entries may have a stale token baseline; display-only reads can hold it, while persisted
  // reads adopt the fresh total so future budget checks use current accounting.
  const shouldHoldStaleStart = !hasFreshStart && options?.adoptFreshBaseline === false;
  const shouldAdoptFreshStart =
    !shouldHoldStaleStart && totalTokens !== undefined && !hasFreshStart;
  const tokenStart = shouldAdoptFreshStart
    ? totalTokens
    : (normalizeTokenCount(goal.tokenStart) ?? totalTokens ?? 0);
  const tokensUsed =
    totalTokens === undefined || shouldAdoptFreshStart || shouldHoldStaleStart
      ? goal.tokensUsed
      : Math.max(goal.tokensUsed, Math.max(0, totalTokens - tokenStart));
  const next: SessionGoal = {
    ...goal,
    tokenStart,
    tokenStartFresh: hasFreshStart || shouldAdoptFreshStart,
    tokensUsed,
  };
  if (
    next.status === "active" &&
    next.tokenBudget !== undefined &&
    tokensUsed >= next.tokenBudget
  ) {
    next.status = "budget_limited";
    next.budgetLimitedAt = now;
    next.updatedAt = now;
  }
  return next;
}

export function buildCreatedSessionGoal(
  entry: SessionEntry,
  options: { objective: string; tokenBudget?: number; verifyCompletion?: boolean },
  now: number,
): SessionGoal {
  const objective = options.objective;
  if (!objective.trim()) {
    throw new SessionGoalTransitionError("objective required");
  }
  // A completed objective no longer blocks the next explicitly requested goal.
  // Unfinished goals retain their status, budget, and operator-owned controls.
  if (entry.goal && entry.goal.status !== "complete") {
    throw new SessionGoalTransitionError("goal already exists");
  }
  const tokenBudget = normalizeTokenBudget(options.tokenBudget);
  const tokenStart = resolveEntryFreshTotalTokens(entry);
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    objective,
    status: "active",
    createdAt: now,
    updatedAt: now,
    tokenStart: tokenStart ?? 0,
    tokenStartFresh: tokenStart !== undefined,
    tokensUsed: 0,
    ...(tokenBudget ? { tokenBudget } : {}),
    continuationTurns: 0,
    // Wait budget of the current automation window; reset by an explicit resume.
    waitCount: 0,
    totalWaitMs: 0,
    // Per-goal opt-in only; a later global switch never opts an existing goal in.
    ...(options.verifyCompletion === true ? { verifyCompletion: true as const } : {}),
  };
}

/**
 * Identity of the goal state a verification verdict judged.
 *
 * The revision moves when the pursuit itself changes: an objective edit or
 * status transition moves `updatedAt`, and every automatic continuation turn
 * increments `continuationTurns`. Bookkeeping writes that do not change the
 * pursuit (recording a verdict, stamping the attention marker) preserve the
 * revision so a passing verdict stays usable until real work follows it.
 */
export function resolveSessionGoalRevision(
  goal: Pick<SessionGoal, "id" | "updatedAt" | "continuationTurns">,
): string {
  return `${goal.id}:${goal.updatedAt}:${goal.continuationTurns}`;
}

export function buildUpdatedSessionGoalStatus(
  entry: SessionEntry,
  options: {
    status: Extract<SessionGoalStatus, "active" | "paused" | "blocked" | "complete">;
    note?: string;
  },
  now: number,
): SessionGoal {
  const accounted = accountSessionGoalUsage(entry, now);
  if (!accounted) {
    throw new SessionGoalTransitionError("goal not found");
  }
  if (
    accounted.status === "complete" &&
    options.status !== "complete" &&
    options.status !== "active"
  ) {
    throw new SessionGoalTransitionError(`goal is already ${accounted.status}`);
  }
  const resetsBudgetWindow =
    options.status === "active" &&
    (accounted.status === "budget_limited" ||
      accounted.status === "usage_limited" ||
      (accounted.tokenBudget !== undefined && accounted.tokensUsed >= accounted.tokenBudget));
  // Resuming from a limited state starts a new budget window at the current fresh token count.
  const freshTokenStart = resetsBudgetWindow ? resolveEntryFreshTotalTokens(entry) : undefined;
  const next: SessionGoal = {
    ...accounted,
    status: options.status,
    updatedAt: now,
    ...(options.note ? { lastStatusNote: options.note } : {}),
    ...(options.status === "paused" ? { pausedAt: now } : {}),
    ...(options.status === "blocked" ? { blockedAt: now } : {}),
    ...(options.status === "complete" ? { completedAt: accounted.completedAt ?? now } : {}),
  };
  // Any status transition is an explicit decision: a pending wait never survives
  // it (complete/blocked/pause end it, resume clears it).
  delete next.wait;
  if (options.status === "active" && (accounted.status !== "active" || accounted.attention)) {
    // An explicit resume starts fresh automation: no budget carry-over and no
    // stale "needs attention" marker from the run that stopped.
    next.continuationTurns = 0;
    delete next.attention;
    // A fresh automation window also resets the wait budget and the anti-chain
    // record, so the resumed pursuit may wait again on a new reason.
    next.waitCount = 0;
    next.totalWaitMs = 0;
    delete next.lastWaitReason;
  }
  if (options.status === "active" && accounted.status !== "active") {
    // An explicit resume also starts a fresh verification episode: the previous
    // verdict judged a pursuit the operator chose to resume, and its attempt
    // count would otherwise stop the next decision immediately. A prior pass
    // never survives a resume.
    delete next.verification;
  }
  if (accounted.status === "complete" && options.status === "active") {
    // Completion belongs to the finished pursuit; a later completion needs its own timestamp.
    delete next.completedAt;
  }
  if (resetsBudgetWindow) {
    next.tokenStart = freshTokenStart ?? 0;
    next.tokenStartFresh = freshTokenStart !== undefined;
    next.tokensUsed = 0;
    delete next.budgetLimitedAt;
    delete next.usageLimitedAt;
  }
  if (
    next.status === "active" &&
    next.tokenBudget !== undefined &&
    next.tokensUsed >= next.tokenBudget
  ) {
    next.status = "budget_limited";
    next.budgetLimitedAt = now;
  }
  return next;
}

/**
 * Arms an explicit wait on an active goal, or throws with the exact reason.
 *
 * The wait budget is counted `waitCount` times and `totalWaitMs` summed per
 * automation window; a resume resets both. A wait whose reason repeats the
 * immediately preceding wait is refused, so a chain needs new evidence.
 */
export function buildSessionGoalWait(
  entry: SessionEntry,
  options: {
    untilMs: number;
    kind: "until" | "duration";
    reason: string;
    expect?: string;
    maxWaitCount: number;
    maxTotalWaitMs: number;
  },
  now: number,
): SessionGoal {
  const accounted = accountSessionGoalUsage(entry, now);
  if (!accounted) {
    throw new SessionGoalWaitRejectionError("goal-not-found", "goal not found");
  }
  if (accounted.status !== "active") {
    throw new SessionGoalWaitRejectionError(
      "goal-not-active",
      `goal is ${accounted.status}, not active; a wait never revives a stopped goal`,
    );
  }
  // Exactly one wait per goal (design decision of this round): a stored wait is
  // refused a second one, loudly and without touching the store, so two waits can
  // never be concurrent and the process timer never has to tell two of them apart.
  // The refusal spends no wait budget.
  if (accounted.wait) {
    throw new SessionGoalWaitRejectionError(
      "goal-wait-already-armed",
      `a wait is already stored until ${new Date(accounted.wait.untilMs).toISOString()} (reason: ${accounted.wait.reason}); exactly one wait exists per goal`,
    );
  }
  if (accounted.lastWaitReason && accounted.lastWaitReason === options.reason) {
    throw new SessionGoalWaitRejectionError(
      "same-reason",
      "a wait for the same reason was already used; call goal_wait again only for a NEW reason with new evidence",
    );
  }
  // Goals persisted before the opt-in wait existed carry neither counter.
  const priorWaitCount = accounted.waitCount ?? 0;
  const priorTotalWaitMs = accounted.totalWaitMs ?? 0;
  if (priorWaitCount >= options.maxWaitCount) {
    throw new SessionGoalWaitRejectionError(
      "count-budget",
      `wait budget reached: ${priorWaitCount} of ${options.maxWaitCount} waits already used`,
    );
  }
  const waitMs = Math.max(0, options.untilMs - now);
  if (priorTotalWaitMs + waitMs > options.maxTotalWaitMs) {
    throw new SessionGoalWaitRejectionError(
      "time-budget",
      `wait budget reached: ${priorTotalWaitMs + waitMs}ms total exceeds the ${options.maxTotalWaitMs}ms cap`,
    );
  }
  const waitCount = priorWaitCount + 1;
  const totalWaitMs = priorTotalWaitMs + waitMs;
  return {
    ...accounted,
    updatedAt: now,
    waitCount,
    totalWaitMs,
    lastWaitReason: options.reason,
    wait: {
      untilMs: options.untilMs,
      reason: options.reason,
      ...(options.expect ? { expect: options.expect } : {}),
      kind: options.kind,
      setAtMs: now,
      waitCount,
      totalWaitMs,
    },
  };
}

export function buildUpdatedSessionGoalObjective(
  entry: SessionEntry,
  objective: string,
  now: number,
): SessionGoal {
  if (!objective.trim()) {
    throw new SessionGoalTransitionError("objective required");
  }
  const accounted = accountSessionGoalUsage(entry, now);
  if (!accounted) {
    throw new SessionGoalTransitionError("goal not found");
  }
  if (accounted.status === "complete") {
    throw new SessionGoalTransitionError(`goal is already ${accounted.status}`);
  }
  // Rewording keeps status and token accounting; only the target moves.
  return { ...accounted, objective, updatedAt: now };
}
