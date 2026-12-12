import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionGoalWait,
  createSessionGoal,
  getSessionGoal,
  setSessionGoalWait,
} from "../../config/sessions/goals.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type SessionEntry,
  type SessionGoal,
} from "../../config/sessions/types.js";
import {
  armGoalWaitForSession,
  armGoalWaitTimer,
  buildGoalWaitWakePrompt,
  cancelGoalWaitTimer,
  disposeGoalWaitTimers,
  GOAL_WAIT_BUDGET_MARKER,
  GOAL_WAIT_WAKE_MARKER,
  isGoalWaitPending,
  isWaitBudgetExhausted,
  peekGoalWaitTimer,
  reconcileGoalWait,
  resolveDueGoalWait,
} from "./goal-wait.js";

const goalState = (overrides: Partial<SessionGoal> = {}): SessionGoal =>
  ({
    schemaVersion: 1,
    id: "goal-1",
    objective: "finish the deploy",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokensUsed: 0,
    continuationTurns: 0,
    waitCount: 0,
    totalWaitMs: 0,
    ...overrides,
  }) as SessionGoal;

const waitState = (overrides: Partial<NonNullable<SessionGoal["wait"]>> = {}) => ({
  untilMs: 2_000,
  reason: "waiting for the deploy",
  kind: "duration" as const,
  setAtMs: 1_000,
  waitCount: 1,
  totalWaitMs: 1_000,
  ...overrides,
});

describe("goal wait state", () => {
  it("is pending only before the deadline and due only after it", () => {
    const goal = goalState({ wait: waitState() });
    expect(isGoalWaitPending(goal, 1_500)).toBe(true);
    expect(isGoalWaitPending(goal, 2_000)).toBe(false);
    expect(resolveDueGoalWait(goal, 1_500)).toBeUndefined();
    expect(resolveDueGoalWait(goal, 2_000)?.reason).toBe("waiting for the deploy");
    expect(isGoalWaitPending(undefined, 1_500)).toBe(false);
    expect(isGoalWaitPending(goalState({ status: "paused", wait: waitState() }), 1_500)).toBe(
      false,
    );
  });

  it("builds the one wait-aware wake prompt with its markers", () => {
    const prompt = buildGoalWaitWakePrompt({
      goal: goalState({ wait: waitState() }),
      wait: waitState({ expect: "deploy green" }),
    });
    expect(prompt).toContain("finish the deploy");
    expect(prompt).toContain(GOAL_WAIT_WAKE_MARKER);
    expect(prompt).toContain("reason: waiting for the deploy; expected: deploy green");
    expect(prompt).toContain("this is not a stall");
    expect(prompt).toContain("Call goal_wait again only for a NEW reason with new evidence");
    expect(prompt).toContain("Verify the entire objective before marking the goal complete.");
    expect(prompt).not.toContain(GOAL_WAIT_BUDGET_MARKER);
    const budgeted = buildGoalWaitWakePrompt({
      goal: goalState({ wait: waitState() }),
      wait: waitState(),
      budgetExhausted: true,
    });
    expect(budgeted).toContain(GOAL_WAIT_BUDGET_MARKER);
  });

  it("marks the wake as budget-spent only when the wait budget itself ran out", () => {
    const spentGoal = goalState({ attention: { reason: "wait-budget", at: 1 } });
    const spent = buildGoalWaitWakePrompt({
      goal: spentGoal,
      wait: waitState(),
      budgetExhausted: isWaitBudgetExhausted(spentGoal),
    });
    expect(spent).toContain(GOAL_WAIT_BUDGET_MARKER);
    const unrelatedGoal = goalState({ attention: { reason: "continuation-budget", at: 1 } });
    const unrelated = buildGoalWaitWakePrompt({
      goal: unrelatedGoal,
      wait: waitState(),
      budgetExhausted: isWaitBudgetExhausted(unrelatedGoal),
    });
    expect(unrelated).not.toContain(GOAL_WAIT_BUDGET_MARKER);
    expect(isWaitBudgetExhausted(goalState({ attention: { reason: "wait-budget", at: 1 } }))).toBe(
      true,
    );
    expect(
      isWaitBudgetExhausted(goalState({ attention: { reason: "verification-attempts", at: 1 } })),
    ).toBe(false);
    expect(isWaitBudgetExhausted(goalState())).toBe(false);
  });
});

describe("goal wait timers", () => {
  it("arms one timer per session, re-arms it, and can be cancelled", () => {
    vi.useFakeTimers();
    try {
      const fired: string[] = [];
      armGoalWaitTimer({
        sessionKey: "s1",
        untilMs: Date.now() + 1_000,
        fire: () => fired.push("first"),
      });
      expect(peekGoalWaitTimer("s1")).toBeDefined();
      armGoalWaitTimer({
        sessionKey: "s1",
        untilMs: Date.now() + 5_000,
        fire: () => fired.push("second"),
      });
      vi.advanceTimersByTime(2_000);
      expect(fired).toEqual([]);
      vi.advanceTimersByTime(4_000);
      expect(fired).toEqual(["second"]);
      expect(peekGoalWaitTimer("s1")).toBeUndefined();
      armGoalWaitTimer({
        sessionKey: "s2",
        untilMs: Date.now() + 1_000,
        fire: () => fired.push("cancelled"),
      });
      expect(cancelGoalWaitTimer("s2")).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(fired).toEqual(["second"]);
      disposeGoalWaitTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms a process timer for a session wait", () => {
    armGoalWaitForSession({
      sessionKey: "s3",
      agentId: "main",
      untilMs: Date.now() + 60_000,
    });
    expect(peekGoalWaitTimer("s3")).toBeGreaterThan(Date.now());
    expect(cancelGoalWaitTimer("s3")).toBe(true);
    expect(peekGoalWaitTimer("s3")).toBeUndefined();
  });
});

describe("goal wait reconciliation", () => {
  const fixture = useTempSessionsFixture("openclaw-goal-wait-reconcile-");
  const sessionKey = "agent:main:test:goal-wait-reconcile";
  const scope = () => ({ sessionKey, storePath: fixture.storePath() });

  const seed = () =>
    upsertSessionEntryCore(scope(), {
      sessionId: "session-1",
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    } as SessionEntry);

  const armExpiredWait = async (now: number) => {
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 1,
      kind: "duration",
      reason: "waiting for CI",
      now,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    return goal;
  };

  beforeEach(() => {
    disposeGoalWaitTimers();
    seed();
  });

  it("is inert while the switch is off", async () => {
    const woken: unknown[] = [];
    const now = Date.parse("2026-12-12T12:00:00Z");
    const goal = await armExpiredWait(now);
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: false,
      now: now + 5_000,
      wake: (input) => woken.push(input),
    });
    expect(outcome).toBe("inert");
    expect(woken).toEqual([]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.setAtMs).toBe(now);
    expect(goal.status).toBe("active");
  });

  it("reports nothing without a wait", async () => {
    await seed();
    await createSessionGoal({ ...scope(), objective: "no wait here" });
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      wake: () => {},
    });
    expect(outcome).toBe("none");
  });

  it("holds a pending wait and arms the process timer", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for CI",
      now,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    const woken: unknown[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 1_000,
      wake: (input) => woken.push(input),
    });
    expect(outcome).toBe("waiting");
    expect(woken).toEqual([]);
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    cancelGoalWaitTimer(sessionKey);
  });

  it("wakes exactly once for a due wait, even across a simulated restart", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await armExpiredWait(now);
    const woken: Array<{ reason: string }> = [];
    const first = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 5_000,
      wake: (input) => woken.push({ reason: input.wait.reason }),
    });
    expect(first).toBe("woke");
    expect(woken).toEqual([{ reason: "waiting for CI" }]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
    // A restart re-reads the store and finds no wait: never a double wake.
    const second = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 6_000,
      wake: (input) => woken.push({ reason: input.wait.reason }),
    });
    expect(second).toBe("none");
    expect(woken).toHaveLength(1);
  });

  it("does not wake when another pass already claimed the wait", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    const goal = await armExpiredWait(now);
    await clearSessionGoalWait({ ...scope(), goalId: goal.id, now: now + 1_000 });
    const woken: unknown[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 2_000,
      wake: (input) => woken.push(input),
    });
    expect(outcome).toBe("none");
    expect(woken).toEqual([]);
  });
});
