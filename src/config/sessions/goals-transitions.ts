import crypto from "node:crypto";
import type { SessionGoal as PublicSessionGoal } from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import type { NormalizedUsage } from "../../agents/usage.js";
import { isAgentHarnessSessionKey } from "../../sessions/agent-harness-session-key.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { resolveFreshSessionTotalTokens } from "./types.js";
import type { SessionEntry, SessionGoal, SessionGoalStatus } from "./types.js";

export function isGoalSupportedAgentRuntime(agentHarnessId: string | undefined): boolean {
  const normalized = agentHarnessId?.trim().toLowerCase();
  return !normalized || normalized === "openclaw" || normalized === "codex";
}

export function resolveGoalRuntimeRefusal(params: {
  executingAgentHarnessId?: string;
  agentHarnessId?: string;
  agentRuntimeOverride?: string;
  sessionKey?: string;
  acpMeta?: SessionEntry["acp"] | null;
}): string | undefined {
  const runtime =
    params.executingAgentHarnessId?.trim() ||
    params.agentRuntimeOverride?.trim() ||
    params.agentHarnessId?.trim();
  if (runtime && !isGoalSupportedAgentRuntime(runtime)) {
    return `Goals are not supported on runtime "${runtime}".`;
  }
  if (
    params.acpMeta != null ||
    (params.sessionKey &&
      (isAcpSessionKey(params.sessionKey) || isAgentHarnessSessionKey(params.sessionKey)))
  ) {
    return "Goals start only in a direct chat session.";
  }
  return undefined;
}

export function projectSessionGoal(goal: SessionGoal): PublicSessionGoal {
  const projected = { ...goal };
  delete projected.budgetWindow;
  return projected;
}

const GOAL_USAGE_UNAVAILABLE_NOTE =
  "Goal token usage was unavailable. Check the provider or CLI result, then resume the Goal.";

export class SessionGoalTransitionError extends Error {
  override name = "SessionGoalTransitionError";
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
  entry: Pick<
    SessionEntry,
    "goal" | "agentHarnessId" | "totalTokens" | "totalTokensFresh" | "totalTokensVersion"
  >,
  now: number,
  options?: { adoptFreshBaseline?: boolean },
): SessionGoal | undefined {
  const goal = entry.goal;
  if (!goal) {
    return undefined;
  }
  if (
    goal.tokenBudget !== undefined &&
    (entry.agentHarnessId === undefined || entry.agentHarnessId === "openclaw")
  ) {
    return limitSessionGoalBudget(goal, now);
  }
  const totalTokens = resolveEntryFreshTotalTokens(entry);
  const hasFreshStart = goal.tokenStartFresh !== false;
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
  return limitSessionGoalBudget(
    {
      ...goal,
      tokenStart,
      tokenStartFresh: hasFreshStart || shouldAdoptFreshStart,
      tokensUsed,
    },
    now,
  );
}

function limitSessionGoalBudget(goal: SessionGoal, now: number): SessionGoal {
  if (
    goal.status === "active" &&
    goal.tokenBudget !== undefined &&
    goal.tokensUsed >= goal.tokenBudget
  ) {
    return { ...goal, status: "budget_limited", budgetLimitedAt: now, updatedAt: now };
  }
  return goal;
}

export function isSessionGoalBudgetLimited(goal: SessionGoal): boolean {
  return (
    goal.status === "budget_limited" ||
    goal.status === "usage_limited" ||
    goal.budgetLimitedAt !== undefined ||
    goal.usageLimitedAt !== undefined ||
    (goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget)
  );
}

export type SessionGoalBudgetAdmission = Pick<SessionGoal, "id" | "tokensUsed" | "budgetWindow">;

/** Aggregate model consumption, not the context observation from the last call. */
export function resolveSettledSessionGoalTokens(
  usage: NormalizedUsage | undefined,
): number | undefined {
  if (!usage || usage.usageReport?.state === "unavailable") {
    return undefined;
  }
  const components = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].map(
    normalizeTokenCount,
  );
  const reportedTotal = normalizeTokenCount(usage.total);
  const total = Math.max(
    reportedTotal ?? 0,
    components.reduce<number>((sum, value) => sum + (value ?? 0), 0),
  );
  const reportedTokens =
    reportedTotal !== undefined || components.some((value) => value !== undefined);
  return total > 0 || (usage.usageReport?.state === "available" && reportedTokens)
    ? total
    : undefined;
}

export function captureSessionGoalBudget(
  goal?: SessionGoal,
): SessionGoalBudgetAdmission | undefined {
  return goal?.status === "active" && goal.tokenBudget !== undefined
    ? { id: goal.id, tokensUsed: goal.tokensUsed, budgetWindow: goal.budgetWindow ?? 0 }
    : undefined;
}

export function applySettledSessionGoalUsage(
  goal: SessionGoal | undefined,
  admitted: SessionGoalBudgetAdmission,
  tokens: number | undefined,
  now: number,
): SessionGoal | undefined {
  if (
    goal?.id !== admitted.id ||
    goal.tokenBudget === undefined ||
    goal.tokensUsed !== admitted.tokensUsed ||
    (goal.budgetWindow ?? 0) !== (admitted.budgetWindow ?? 0)
  ) {
    return undefined;
  }
  if (tokens === undefined) {
    if (goal.usageLimitedAt !== undefined) {
      return undefined;
    }
    return {
      ...goal,
      usageLimitedAt: now,
      updatedAt: now,
      ...(goal.status === "active"
        ? { status: "usage_limited" as const, lastStatusNote: GOAL_USAGE_UNAVAILABLE_NOTE }
        : {}),
    };
  }
  return tokens > 0
    ? limitSessionGoalBudget({ ...goal, tokensUsed: goal.tokensUsed + tokens }, now)
    : undefined;
}

export function buildCreatedSessionGoal(
  entry: SessionEntry,
  options: { objective: string; tokenBudget?: number },
  now: number,
): SessionGoal {
  const objective = options.objective;
  if (!objective.trim()) {
    throw new SessionGoalTransitionError("objective required");
  }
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
  };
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
  const resetsBudgetWindow = options.status === "active" && isSessionGoalBudgetLimited(accounted);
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
  if (accounted.status === "complete" && options.status === "active") {
    delete next.completedAt;
  }
  if (resetsBudgetWindow) {
    next.tokenStart = freshTokenStart ?? 0;
    next.tokenStartFresh = freshTokenStart !== undefined;
    next.tokensUsed = 0;
    next.budgetWindow = (accounted.budgetWindow ?? 0) + 1;
    delete next.budgetLimitedAt;
    delete next.usageLimitedAt;
    if (accounted.lastStatusNote === GOAL_USAGE_UNAVAILABLE_NOTE && options.note === undefined) {
      delete next.lastStatusNote;
    }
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
  return { ...accounted, objective, updatedAt: now };
}
