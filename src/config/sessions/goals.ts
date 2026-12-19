import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  recordSessionGoalChanged,
  type SessionStateActorType,
} from "../../sessions/session-state-events.js";
import { formatTokenCount } from "../../utils/token-format.js";
import {
  accountSessionGoalUsage,
  buildCreatedSessionGoal,
  buildSessionGoalWait,
  buildUpdatedSessionGoalObjective,
  buildUpdatedSessionGoalStatus,
  resolveSessionGoalRevision,
  SessionGoalWaitRejectionError,
  type SessionGoalWaitRejection,
  SessionGoalTransitionError,
} from "./goals-transitions.js";
import { patchSessionEntryCore } from "./session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import type {
  SessionEntry,
  SessionGoal,
  SessionGoalAttention,
  SessionGoalStatus,
  SessionGoalVerification,
} from "./types.js";

type SessionGoalSnapshot = {
  status: "missing" | "found";
  goal?: SessionGoal;
  /**
   * Incarnation of the entry the goal was read from. A conditional clear binds
   * to it so a wait can never be dropped from a replacement transcript that
   * happens to reuse the key.
   */
  sessionId?: string;
  /** Lifecycle revision of the entry the goal was read from. */
  lifecycleRevision?: string;
};

type SessionGoalStoreOptions = {
  sessionKey: string;
  storePath?: string;
  now?: number;
  fallbackEntry?: SessionEntry;
  persist?: boolean;
  actor?: { type: SessionStateActorType; id?: string };
  agentId?: string;
};

type CreateSessionGoalOptions = SessionGoalStoreOptions & {
  objective: string;
  tokenBudget?: number;
  /** Per-goal opt-in for adversarial completion verification; captured at creation. */
  verifyCompletion?: boolean;
};

type UpdateSessionGoalStatusOptions = SessionGoalStoreOptions & {
  status: Extract<SessionGoalStatus, "active" | "paused" | "blocked" | "complete">;
  note?: string;
};

export const MODEL_UPDATABLE_SESSION_GOAL_STATUSES = ["complete", "blocked"] as const;

/** Duration rendering for the waiting line; bounded and never the objective. */
function formatWaitDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h${rest}m` : `${hours}h`;
}

const goalLog = createSubsystemLogger("sessions/goal");

function nowMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function recordGoalChange(
  options: SessionGoalStoreOptions,
  entry: SessionEntry,
  summary: string,
): Promise<void> {
  return recordSessionGoalChanged({
    sessionKey: options.sessionKey,
    entry,
    actor: options.actor,
    agentId: options.agentId,
    summary,
  });
}

export function resolveSessionGoalDisplayState(
  entry: Pick<SessionEntry, "goal" | "totalTokens" | "totalTokensFresh" | "totalTokensVersion">,
  now?: number,
  options?: { adoptFreshBaseline?: boolean },
): SessionGoal | undefined {
  return accountSessionGoalUsage(entry, nowMs(now), options);
}

export function formatSessionGoalStatus(goal: SessionGoal | undefined): string {
  if (!goal) {
    return "No goal for this session.\nStart one with /goal start <objective>.";
  }
  const budget =
    goal.tokenBudget === undefined
      ? ""
      : `Token budget: ${formatTokenCount(goal.tokensUsed)}/${formatTokenCount(goal.tokenBudget)}`;
  const note = goal.lastStatusNote ? `Last status note: ${goal.lastStatusNote}` : "";
  // Automation can stop at a cap without the executor completing the goal. The
  // status is the durable surface for that stop: the one-shot notice may be
  // lost to a delivery failure, so the marker is also readable here.
  const attention = goal.attention
    ? `Needs attention: goal automation stopped (${goal.attention.reason}); /goal resume to continue.`
    : "";
  // Explicit waits are visible on the operator surface, never the awaited objective.
  const waiting = goal.wait
    ? `Waiting until ${new Date(goal.wait.untilMs).toISOString()} — ${goal.wait.reason} (waited: ${goal.waitCount ?? 0}x / total ${formatWaitDuration(goal.totalWaitMs ?? 0)})`
    : "";
  const commands = resolveGoalCommandHint(goal.status);
  return [
    "Goal",
    `Status: ${goal.status}`,
    `Objective: ${goal.objective}`,
    `Tokens used: ${formatTokenCount(goal.tokensUsed)}`,
    ...(budget ? [budget] : []),
    `Settled automatic turns: ${goal.continuationTurns}`,
    ...(note ? [note] : []),
    ...(waiting ? [waiting] : []),
    ...(attention ? [attention] : []),
    "",
    `Commands: ${commands}`,
  ].join("\n");
}

function resolveGoalCommandHint(status: SessionGoalStatus): string {
  switch (status) {
    case "active":
      return [
        "/goal edit <objective>, /goal pause, /goal complete, /goal clear",
        "If progress stops, check queued inputs and worker results. When the session is idle, use /goal resume.",
      ].join("\n");
    case "paused":
    case "blocked":
    case "usage_limited":
    case "budget_limited":
      return "/goal resume, /goal edit <objective>, /goal clear";
    case "complete":
      return "/goal resume, /goal clear";
  }
  return "/goal";
}

export async function getSessionGoal(
  options: SessionGoalStoreOptions,
): Promise<SessionGoalSnapshot> {
  const now = nowMs(options.now);
  if (options.persist === false) {
    // Status rendering should not write incidental budget/baseline adoption unless callers opt in.
    return withSessionEntryReadOnlyInWorker(
      { sessionKey: options.sessionKey, storePath: options.storePath },
      () => {},
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        const entry = read.value ?? options.fallbackEntry;
        const goal = entry
          ? resolveSessionGoalDisplayState(entry, now, { adoptFreshBaseline: false })
          : undefined;
        return goal
          ? {
              status: "found",
              goal,
              ...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
              ...(entry?.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
            }
          : { status: "missing" };
      },
    );
  }
  let goal: SessionGoal | undefined;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const accounted = accountSessionGoalUsage(entry, now);
      goal = accounted;
      if (!accounted || JSON.stringify(accounted) === JSON.stringify(entry.goal)) {
        return null;
      }
      return { goal: accounted };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (!result || !goal) {
    return { status: "missing" };
  }
  return { status: "found", goal };
}

export async function createSessionGoal(options: CreateSessionGoalOptions): Promise<SessionGoal> {
  const objective = options.objective.trim();
  if (!objective) {
    throw new Error("objective required");
  }
  const now = nowMs(options.now);
  let created: SessionGoal | undefined;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      created = buildCreatedSessionGoal(
        entry,
        {
          objective,
          tokenBudget: options.tokenBudget,
          ...(options.verifyCompletion === true ? { verifyCompletion: true } : {}),
        },
        now,
      );
      return { goal: created };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (!result || !created) {
    throw new Error("session not found");
  }
  await recordGoalChange(options, result, "goal created");
  return { ...created };
}

export async function updateSessionGoalStatus(
  options: UpdateSessionGoalStatusOptions,
): Promise<SessionGoal> {
  return updateSessionGoal(
    options,
    (entry, now) => {
      const goal = entry.goal;
      if (
        options.actor?.type === "agent" &&
        entry.startedAt !== undefined &&
        entry.endedAt === undefined &&
        goal &&
        goal.updatedAt > Math.max(entry.startedAt, goal.createdAt)
      ) {
        throw new SessionGoalTransitionError("goal changed after this turn started");
      }
      return buildUpdatedSessionGoalStatus(entry, options, now);
    },
    (goal) => `goal status changed to ${goal.status}`,
  );
}

export async function updateSessionGoalObjective(
  options: SessionGoalStoreOptions & { objective: string },
): Promise<SessionGoal> {
  const objective = options.objective.trim();
  if (!objective) {
    throw new Error("objective required");
  }
  return updateSessionGoal(
    options,
    (entry, now) => buildUpdatedSessionGoalObjective(entry, objective, now),
    () => "goal objective changed",
  );
}

async function updateSessionGoal(
  options: SessionGoalStoreOptions,
  update: (entry: SessionEntry, now: number) => SessionGoal,
  summarize: (goal: SessionGoal) => string,
): Promise<SessionGoal> {
  const now = nowMs(options.now);
  let updated: SessionGoal | undefined;
  let foundSession = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      foundSession = true;
      updated = update(entry, now);
      return { goal: updated };
    },
  );
  if (!result || !updated) {
    throw new Error(foundSession ? "goal not found" : "session not found");
  }
  await recordGoalChange(options, result, summarize(updated));
  return { ...updated };
}

type GoalVerificationRecordInput = Omit<SessionGoalVerification, "attempts"> & {
  attempts?: number;
};

type SessionGoalConditionalPatchOptions = SessionGoalStoreOptions & {
  goalId: string;
};

/**
 * Records one verifier verdict on the goal. Refuses (and reports `false`) when
 * the goal was replaced, cleared, or moved to another revision while the
 * verifier ran, so a stale verdict never authorizes completion.
 *
 * The write is bookkeeping: it preserves the goal's `updatedAt`, so the
 * revision the verdict names stays current until real work moves the pursuit.
 */
export async function recordSessionGoalVerification(
  options: SessionGoalConditionalPatchOptions & {
    revision: string;
    verification: GoalVerificationRecordInput;
  },
): Promise<{ recorded: boolean }> {
  let recorded = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal || goal.id !== options.goalId) {
        return null;
      }
      if (resolveSessionGoalRevision(goal) !== options.revision) {
        return null;
      }
      recorded = true;
      return {
        goal: {
          ...goal,
          verification: {
            ...options.verification,
            attempts: Math.max(0, options.verification.attempts ?? 0),
          },
        },
      };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  return { recorded: Boolean(result && recorded) };
}

/**
 * Drops the stored verifier record (verdict and attempt count). Called when an
 * ordinary user-originated turn ends: the verdict judged an earlier state of the
 * session's work, and the design requires the next claim to be re-verified
 * rather than reusing a pass that later work may have undone. An automatic goal
 * continuation never drops its own verdict — the passing handoff needs it.
 */
export async function clearSessionGoalVerification(
  options: SessionGoalConditionalPatchOptions,
): Promise<{ cleared: boolean }> {
  let cleared = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal || goal.id !== options.goalId || !goal.verification) {
        return null;
      }
      cleared = true;
      const { verification: _dropped, ...rest } = goal;
      return { goal: rest };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  return { cleared: Boolean(result && cleared) };
}

/**
 * Increments the automatic-continuation budget. Reports `capped` without
 * queueing more work once the budget is spent, and `stale` when the goal moved
 * on. The cap stamps the one-time attention marker in the same write so the
 * stop notice can be emitted exactly once.
 */
export async function advanceSessionGoalContinuation(
  options: SessionGoalConditionalPatchOptions & { maxTurns: number },
): Promise<{
  status: "advanced" | "capped" | "stale";
  attentionRecorded?: boolean;
  goal?: SessionGoal;
}> {
  // An object holder keeps the union type readable after the patch callback;
  // a plain `let` would be narrowed to its initializer across the closure.
  const outcome: {
    status: "advanced" | "capped" | "stale";
    attentionRecorded: boolean;
    goal?: SessionGoal;
  } = { status: "stale", attentionRecorded: false };
  let patchApplied = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal || goal.id !== options.goalId || goal.status !== "active") {
        return null;
      }
      if (goal.continuationTurns >= options.maxTurns) {
        outcome.status = "capped";
        if (goal.attention) {
          return null;
        }
        outcome.attentionRecorded = true;
        patchApplied = true;
        return {
          goal: {
            ...goal,
            attention: {
              reason: "continuation-budget" as const,
              at: nowMs(options.now),
            },
          },
        };
      }
      outcome.status = "advanced";
      patchApplied = true;
      const next: SessionGoal = {
        ...goal,
        // Budget bookkeeping only: the pursuit itself did not change here, but
        // the counter is part of the revision, so the advanced row is reported
        // back to callers that must bind state to the turn this queue creates.
        continuationTurns: goal.continuationTurns + 1,
      };
      outcome.goal = next;
      return { goal: next };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (!patchApplied) {
    // Either the goal moved on, or the marker was already stamped by an
    // earlier caller: both mean this call changed nothing.
    return { status: result ? "capped" : "stale", attentionRecorded: false };
  }
  return outcome.status === "capped"
    ? { status: outcome.status, attentionRecorded: outcome.attentionRecorded }
    : { status: outcome.status, ...(outcome.goal ? { goal: outcome.goal } : {}) };
}

/**
 * Stamps the one-time "needs attention" marker that stops automatic turns.
 * Only the first caller writes, so the visible message is emitted once.
 */
export async function markSessionGoalAttention(
  options: SessionGoalConditionalPatchOptions & {
    reason: SessionGoalAttention["reason"];
    detail?: string;
    summary: string;
  },
): Promise<{ recorded: boolean }> {
  let recorded = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal || goal.id !== options.goalId || goal.status !== "active") {
        return null;
      }
      if (goal.attention) {
        return null;
      }
      recorded = true;
      return {
        goal: {
          ...goal,
          attention: {
            reason: options.reason,
            at: nowMs(options.now),
            ...(options.detail ? { detail: options.detail } : {}),
          },
        },
      };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (result && recorded) {
    // The marker is already durable, so a failed change record would otherwise
    // leave automation stopped with no visible notice and no trace. Record the
    // failure; the goal state itself stays exactly as written above.
    try {
      await recordGoalChange(options, result, options.summary);
    } catch (error) {
      goalLog.warn("goal attention notice could not be recorded", {
        sessionKey: options.sessionKey,
        goalId: options.goalId,
        reason: options.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { recorded: Boolean(result && recorded) };
}

type SetSessionGoalWaitOptions = SessionGoalStoreOptions & {
  goalId?: string;
  untilMs: number;
  kind: "until" | "duration";
  reason: string;
  expect?: string;
  maxWaitCount: number;
  maxTotalWaitMs: number;
};

export type SetSessionGoalWaitResult =
  | { status: "armed"; goal: SessionGoal }
  | {
      status: "rejected";
      code: SessionGoalWaitRejection;
      error: string;
      /** True when this call stamped the one-time wait-budget marker. */
      attentionRecorded: boolean;
      /**
       * The wait that already stood, for the `goal-wait-already-armed` refusal:
       * the caller names it back to the model and never guesses at it.
       */
      existingWait?: { untilMs: number; reason: string };
      goal?: SessionGoal;
    };

/**
 * Arms an explicit, durable wait on the goal through the ordinary goal write
 * path, so it survives a restart. A refusal is reported loudly with its exact
 * code; a budget refusal additionally stamps the one-time `wait-budget`
 * attention marker, and it never stores a wait.
 *
 * Exactly one wait exists per goal: while a wait is stored a second one is
 * refused (`goal-wait-already-armed`) inside the same transaction that would have
 * written it, so the refusal cannot race a concurrent write and changes nothing.
 */
export async function setSessionGoalWait(
  options: SetSessionGoalWaitOptions,
): Promise<SetSessionGoalWaitResult> {
  const now = nowMs(options.now);
  let armed: SessionGoal | undefined;
  let rejection: SessionGoalWaitRejectionError | undefined;
  let existingWait: { untilMs: number; reason: string } | undefined;
  let attentionRecorded = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal || (options.goalId !== undefined && goal.id !== options.goalId)) {
        rejection = new SessionGoalWaitRejectionError("goal-not-found", "goal not found");
        return null;
      }
      try {
        armed = buildSessionGoalWait(
          entry,
          {
            untilMs: options.untilMs,
            kind: options.kind,
            reason: options.reason,
            ...(options.expect ? { expect: options.expect } : {}),
            maxWaitCount: options.maxWaitCount,
            maxTotalWaitMs: options.maxTotalWaitMs,
          },
          now,
        );
      } catch (error) {
        if (!(error instanceof SessionGoalWaitRejectionError)) {
          throw error;
        }
        rejection = error;
        // Exactly one wait per goal: the refusal names the standing wait back to
        // the caller. Nothing is written, and no wait budget is spent.
        if (error.code === "goal-wait-already-armed" && goal.wait) {
          existingWait = { untilMs: goal.wait.untilMs, reason: goal.wait.reason };
        }
        // A spent wait budget stops the loop loudly: the marker is stamped in the
        // same write, and no wait is stored, so the next turn just continues.
        if ((error.code === "count-budget" || error.code === "time-budget") && !goal.attention) {
          attentionRecorded = true;
          return {
            goal: {
              ...goal,
              attention: { reason: "wait-budget" as const, at: now, detail: error.message },
            },
          };
        }
        return null;
      }
      return { goal: armed };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (rejection) {
    const refused: SessionGoalWaitRejectionError = rejection;
    return {
      status: "rejected",
      code: refused.code,
      error: refused.message,
      attentionRecorded: Boolean(result && attentionRecorded),
      ...(existingWait ? { existingWait } : {}),
      ...(result?.goal ? { goal: result.goal } : {}),
    };
  }
  if (!result || !armed) {
    return {
      status: "rejected",
      code: "goal-not-found",
      error: "session not found",
      attentionRecorded: false,
    };
  }
  const cleared = armed;
  await recordGoalChange(
    options,
    result,
    `goal waiting until ${new Date(cleared.wait?.untilMs ?? now).toISOString()}`,
  );
  return { status: "armed", goal: { ...cleared } };
}

/**
 * Clears the stored wait. Idempotent: a second pass sees no wait and reports
 * `false`, which is what keeps a restart from double-waking a goal. Passing the
 * observed `setAtMs` (or `expectedUntilMs`) confines the clear to that exact
 * wait, so a concurrent re-arm is never dropped by a stale claim.
 */
export async function clearSessionGoalWait(
  options: SessionGoalStoreOptions & {
    goalId?: string;
    expectedSetAtMs?: number;
    expectedUntilMs?: number;
    /** Incarnation of the transcript the wait was observed on. */
    expectedSessionId?: string;
  },
): Promise<{ cleared: boolean }> {
  let cleared = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const goal = entry.goal;
      if (!goal?.wait) {
        return null;
      }
      if (
        options.expectedSessionId !== undefined &&
        entry.sessionId !== options.expectedSessionId
      ) {
        return null;
      }
      if (options.goalId !== undefined && goal.id !== options.goalId) {
        return null;
      }
      if (options.expectedSetAtMs !== undefined && goal.wait.setAtMs !== options.expectedSetAtMs) {
        return null;
      }
      if (options.expectedUntilMs !== undefined && goal.wait.untilMs !== options.expectedUntilMs) {
        return null;
      }
      cleared = true;
      const { wait: _dropped, ...rest } = goal;
      return { goal: rest };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (result && cleared) {
    await recordGoalChange(options, result, "goal wait cleared");
  }
  return { cleared: Boolean(result && cleared) };
}

export async function clearSessionGoal(options: SessionGoalStoreOptions): Promise<boolean> {
  let removed = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      if (!entry.goal) {
        return null;
      }
      removed = true;
      return { goal: undefined };
    },
  );
  if (result && removed) {
    await recordGoalChange(options, result, "goal cleared");
  }
  return Boolean(result && removed);
}
