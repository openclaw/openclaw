import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  clearSessionGoalWait,
  createSessionGoal,
  getSessionGoal,
  setSessionGoalWait,
  updateSessionGoalStatus,
} from "../../config/sessions/goals.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type SessionEntry,
  type SessionGoal,
} from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  armGoalWaitForSession,
  armGoalWaitTimer,
  buildGoalWaitWakePrompt,
  cancelGoalWaitTimer,
  deliverGoalWaitWake,
  disposeGoalWaitTimers,
  fireGoalWaitForStoredInstance,
  GOAL_WAIT_BUDGET_MARKER,
  GOAL_WAIT_WAKE_MARKER,
  isGoalWaitPending,
  isWaitBudgetExhausted,
  peekGoalWaitTimer,
  reconcileGoalWait,
  resolveDueGoalWait,
} from "./goal-wait.js";

// The round-3 and round-4 reviews measured the timer defects with a *delayed*
// response to an older pass's store read (their SQLite probes held the reply of the
// older run until `/goal resume` had dropped that wait and a newer `goal_wait` had
// armed its own). This wrapper reproduces exactly that seam in-process: while
// `delayedRead.current` is set, the `holdAt`-th `getSessionGoal` response is held
// until the test releases it.
const delayedRead = vi.hoisted(() => ({
  current: null as null | {
    holdAt: number;
    count: number;
    seen: () => void;
    hold: Promise<void>;
  },
}));

vi.mock("../../config/sessions/goals.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/goals.js")>();
  return {
    ...actual,
    getSessionGoal: async (options: Parameters<typeof actual.getSessionGoal>[0]) => {
      const value = await actual.getSessionGoal(options);
      const gate = delayedRead.current;
      if (gate) {
        gate.count += 1;
        if (gate.count >= gate.holdAt) {
          delayedRead.current = null;
          gate.seen();
          await gate.hold;
        }
      }
      return value;
    },
  };
});

/**
 * Holds the response of the `holdAt`-th `getSessionGoal` call (1 = the next one) until
 * `release()` runs, reproducing a store read whose response lands after the store moved
 * on - the seam both review probes used.
 */
function holdStoreRead(holdAt = 1) {
  let seen: () => void = () => {};
  const seenPromise = new Promise<void>((resolve) => {
    seen = resolve;
  });
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  delayedRead.current = { holdAt, count: 0, seen, hold };
  return { seen: seenPromise, release };
}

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
      // Both arms name the same wait instance, so the second refreshes the first -
      // the plain one-timer-per-session path.
      armGoalWaitTimer({
        sessionKey: "s1",
        untilMs: Date.now() + 1_000,
        setAtMs: 1,
        fire: () => fired.push("first"),
      });
      expect(peekGoalWaitTimer("s1")).toBeDefined();
      armGoalWaitTimer({
        sessionKey: "s1",
        untilMs: Date.now() + 5_000,
        setAtMs: 1,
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
        setAtMs: 2,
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

  it("lets a newer wait take the slot and refuses a strictly older one", () => {
    vi.useFakeTimers();
    try {
      const fired: string[] = [];
      // Exactly one wait exists per goal, so the slot is forward-only: the newer
      // instance (20) takes it from whatever stood there, and the superseded instance
      // (10) - whose arm can be delayed past the newer write - is refused and leaves
      // the newer deadline standing. This is the round-4 "delayed arm" defect: red
      // when an arm only had to name the wait it itself had read.
      const newerDeadline = Date.now() + 5_000;
      armGoalWaitTimer({
        sessionKey: "s4",
        untilMs: Date.now() + 1_000,
        setAtMs: 10,
        fire: () => fired.push("older"),
      });
      expect(
        armGoalWaitTimer({
          sessionKey: "s4",
          untilMs: newerDeadline,
          setAtMs: 20,
          fire: () => fired.push("newer"),
        }),
      ).toBe(true);
      expect(peekGoalWaitTimer("s4")).toBe(newerDeadline);
      expect(
        armGoalWaitTimer({
          sessionKey: "s4",
          untilMs: newerDeadline + 4_000,
          setAtMs: 10,
          fire: () => fired.push("superseded"),
        }),
      ).toBe(false);
      expect(peekGoalWaitTimer("s4")).toBe(newerDeadline);
      vi.advanceTimersByTime(10_000);
      // Only the newer wait fires; the superseded arm never armed one.
      expect(fired).toEqual(["newer"]);
      disposeGoalWaitTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms a process timer for a session wait", () => {
    // `setAtMs` is the caller's proof that the store holds this wait (the tool passes
    // the write it just committed); without it the arm would set nothing.
    armGoalWaitForSession({
      sessionKey: "s3",
      agentId: "main",
      untilMs: Date.now() + 60_000,
      setAtMs: 3,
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

  beforeEach(async () => {
    disposeGoalWaitTimers();
    await seed();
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

  it("keeps a newer wait's timer when a superseded handoff's acceptance lands after a re-arm", async () => {
    // Real-clock basis: this test arms a real timer, so a fixed instant in the past
    // would fire the moment it is armed instead of waiting for its instance.
    const now = Date.now();
    const goal = await armExpiredWait(now);
    const observed = (await getSessionGoal({ ...scope(), persist: false })).goal;
    if (!observed?.wait) {
      throw new Error("expected a stored wait");
    }
    let signalWake: () => void = () => {};
    const wakeStarted = new Promise<void>((resolve) => {
      signalWake = resolve;
    });
    let acceptWake: (value: boolean) => void = () => {};
    const staleHandoff = deliverGoalWaitWake({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      goal: observed,
      wait: observed.wait,
      wake: () => {
        // This handoff has already read wait A and is now awaiting its acceptance, so
        // the newer wait B below is guaranteed to be stored after that read.
        signalWake();
        return new Promise<boolean>((resolve) => {
          acceptWake = resolve;
        });
      },
    });
    await wakeStarted;
    // `/goal resume` drops wait A and a newer wait B replaces it, armed by its own
    // write path.
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    const newerSetAt = now + 10_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for the reviewer",
      now: newerSetAt,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: now + 600_000,
      setAtMs: newerSetAt,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    // The delayed acceptance lands after the store moved on: the conditional clear
    // reports stale, and only A's own entry may be released - never B's.
    acceptWake(true);
    expect(await staleHandoff).toBe("stale");
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.reason).toBe(
      "waiting for the reviewer",
    );
    cancelGoalWaitTimer(sessionKey);
  });

  it("arms no retry and keeps a newer wait's timer when a superseded handoff is rejected", async () => {
    // Same real-clock basis as the accepted case: this test arms a real timer.
    const now = Date.now();
    const goal = await armExpiredWait(now);
    const observed = (await getSessionGoal({ ...scope(), persist: false })).goal;
    if (!observed?.wait) {
      throw new Error("expected a stored wait");
    }
    let signalWake: () => void = () => {};
    const wakeStarted = new Promise<void>((resolve) => {
      signalWake = resolve;
    });
    let rejectWake: (value: boolean) => void = () => {};
    const staleHandoff = deliverGoalWaitWake({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      goal: observed,
      wait: observed.wait,
      wake: () => {
        // This handoff has already read wait A and is now awaiting its acceptance, so
        // the newer wait B below is guaranteed to be stored after that read.
        signalWake();
        return new Promise<boolean>((resolve) => {
          rejectWake = resolve;
        });
      },
    });
    await wakeStarted;
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    const newerSetAt = now + 10_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for the reviewer",
      now: newerSetAt,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: now + 600_000,
      setAtMs: newerSetAt,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    // The delayed *rejection* lands after the store moved on: the bounded retry it
    // would arm belongs to wait A, and a retry only ever re-attempts the instance a
    // successful read returned - here B, so nothing is armed and B keeps its timer.
    rejectWake(false);
    expect(await staleHandoff).toBe("unaccepted");
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.reason).toBe(
      "waiting for the reviewer",
    );
    cancelGoalWaitTimer(sessionKey);
  });

  it("releases a cleared wait's timer so a later wait arms and wakes once", async () => {
    // Measured defect: A arms a long wait, `/goal resume` drops the stored wait but
    // leaves A's process timer standing, and the timer gate then refuses to arm a
    // later, shorter wait B. The lock may only keep a timer that is still the stored
    // wait; a cleared wait's timer is stale and must be released for B to arm.
    const now = Date.now();
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    const setA = now;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for CI",
      now: setA,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: now + 600_000,
      setAtMs: setA,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    // `/goal resume` is a status transition: it drops the stored wait but does not
    // cancel the process timer, so A's entry stands with nothing left in the store.
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBe(now + 600_000);
    // A later, shorter wait B is stored and must arm despite the stale timer.
    const setB = now + 5_000;
    const untilB = now + 5_001;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    // At B's deadline exactly one wake is delivered for B - never A's.
    const woken: string[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: untilB,
      wake: (input) => {
        woken.push(input.wait.reason);
        return true;
      },
    });
    expect(outcome).toBe("woke");
    expect(woken).toEqual(["waiting for the deploy"]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });

  it("keeps a newer wait's deadline when an older pass's store read lands after a resume and a re-arm", async () => {
    // The round-3 review measured this with an injected read delay: A waits 600 s,
    // the older reconciliation's read response is held until `/goal resume` dropped A
    // and a newer `goal_wait` B was armed for 1 s, and the older pass then put A's
    // deadline back into the slot - B 287 ms overdue, still stored, zero wakes, the
    // wrong deadline 598 875 ms behind B's. The pass may no longer use the read it
    // started with: the slot is forward-only, so the wait it read is strictly older
    // than the entry standing there and its arm is refused.
    const now = Date.now();
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    const setA = now;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for CI",
      now: setA,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    const staleWakes: string[] = [];
    // The older pass reads wait A; its response is held from here on.
    const held = holdStoreRead(1);
    const stalePass = reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 5_000,
      wake: (input) => {
        staleWakes.push(input.wait.reason);
        return true;
      },
    });
    await held.seen;
    // `/goal resume` drops A without cancelling the process timer.
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    // A newer, much shorter wait B is stored and armed by its own write path.
    const setB = now + 2_000;
    const untilB = now + 3_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    // The delayed response of the older pass lands now, after B replaced A.
    held.release();
    await stalePass;
    // The slot still projects B - never A's superseded deadline.
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    expect(staleWakes).toEqual([]);
    // B is delivered exactly once, at its own deadline; A is never delivered.
    const woken: string[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: untilB,
      wake: (input) => {
        woken.push(input.wait.reason);
        return true;
      },
    });
    expect(outcome).toBe("woke");
    expect(woken).toEqual(["waiting for the deploy"]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });

  it("does nothing on a fire whose store no longer holds its instance", async () => {
    const now = Date.now();
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: now + 600_000,
      kind: "duration",
      reason: "waiting for the deploy",
      now: now + 1_000,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    // A superseded arm can still slip into an *empty* slot (the newest wait's timer
    // already fired, say). Its fire then finds the store holding a different instance
    // and must change nothing at all: no wake, no clear, no store write.
    let ran = 0;
    const fired = await fireGoalWaitForStoredInstance({
      sessionKey,
      storePath: fixture.storePath(),
      setAtMs: now,
      run: async () => {
        ran += 1;
      },
    });
    expect(fired).toBe(false);
    expect(ran).toBe(0);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.reason).toBe(
      "waiting for the deploy",
    );
  });

  it("keeps a newer wait's deadline when a superseded projection read lands after a resume and a re-arm", async () => {
    // The round-4 probe held the *last* store read before the arm - the projection's own
    // read - until `/goal resume` had dropped A and a newer `goal_wait` B had armed its
    // 1 s deadline; the older pass then put A's 600 s deadline back (B 287 ms overdue,
    // still stored, zero wakes). With the slot forward-only that read can only ever arm a
    // wait the process has already armed.
    const now = Date.now();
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
    const staleWakes: string[] = [];
    // Read 1 is the pass's own goal read, read 2 is the projection's.
    const held = holdStoreRead(2);
    const stalePass = reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 5_000,
      wake: (input) => {
        staleWakes.push(input.wait.reason);
        return true;
      },
    });
    await held.seen;
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    const setB = now + 2_000;
    const untilB = now + 3_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    held.release();
    await stalePass;
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    expect(staleWakes).toEqual([]);
    // B is delivered exactly once, at its own deadline; A is never delivered.
    const woken: string[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: untilB,
      wake: (input) => {
        woken.push(input.wait.reason);
        return true;
      },
    });
    expect(outcome).toBe("woke");
    expect(woken).toEqual(["waiting for the deploy"]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });

  it("refuses an arm whose superseded write reply landed after a newer wait", async () => {
    // The round-4 probe held the reply of A's own `goal_wait` write (the session-event
    // record between the commit and the arm) until `/goal resume` and B's real tool call
    // had run; A's arm then overwrote B's timer. The slot is forward-only now, so that arm
    // is refused and B keeps the deadline it armed.
    const now = Date.now();
    await seed();
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    const setA = now;
    const untilA = now + 600_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilA,
      kind: "duration",
      reason: "waiting for CI",
      now: setA,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    const setB = now + 2_000;
    const untilB = now + 3_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    // A's delayed arm lands now, after B's.
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilA,
      setAtMs: setA,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    const woken: string[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: untilB,
      wake: (input) => {
        woken.push(input.wait.reason);
        return true;
      },
    });
    expect(outcome).toBe("woke");
    expect(woken).toEqual(["waiting for the deploy"]);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });

  it("does not disarm a newer wait's timer when a superseded pass read no wait", async () => {
    const now = Date.now();
    await seed();
    await createSessionGoal({ ...scope(), objective: "ship it" });
    // The pass reads a goal without a wait; its response is held until a newer wait is
    // stored and armed.
    const held = holdStoreRead(1);
    const stalePass = reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now,
      wake: () => true,
    });
    await held.seen;
    const setB = now + 1_000;
    const untilB = now + 2_000;
    const goal = (await getSessionGoal({ ...scope(), persist: false })).goal;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal?.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    held.release();
    expect(await stalePass).toBe("none");
    // The newer wait's timer survives, and it is still delivered exactly once.
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    const woken: string[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: untilB,
      wake: (input) => {
        woken.push(input.wait.reason);
        return true;
      },
    });
    expect(outcome).toBe("woke");
    expect(woken).toEqual(["waiting for the deploy"]);
  });

  it("does not disarm a newer wait's timer when a superseded pass read an inactive goal", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await seed();
    // The state the pass will read: a paused goal that still carries wait A.
    await upsertSessionEntryCore(scope(), {
      goal: goalState({
        status: "paused",
        wait: {
          untilMs: now + 600_000,
          reason: "waiting for CI",
          kind: "duration",
          setAtMs: 1,
          waitCount: 1,
          totalWaitMs: 0,
        },
      }),
    } as SessionEntry);
    const held = holdStoreRead(1);
    const stalePass = reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 1_000,
      wake: () => true,
    });
    await held.seen;
    // Meanwhile the operator resumes the goal and a newer wait B is stored and armed.
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 2_000 });
    const setB = now + 3_000;
    const untilB = now + 600_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: "goal-1",
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    held.release();
    expect(await stalePass).toBe("inactive");
    // Only the instance the pass observed may be disarmed - never the newer wait.
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    cancelGoalWaitTimer(sessionKey);
  });

  it("wakes nothing when the store no longer holds the wait the pass observed", async () => {
    const now = Date.now();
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
    const staleWakes: string[] = [];
    // The pass reads wait A (already due) and its response is held until the store holds
    // the newer wait B.
    const held = holdStoreRead(1);
    const stalePass = reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 5_000,
      wake: (input) => {
        staleWakes.push(input.wait.reason);
        return true;
      },
    });
    await held.seen;
    await updateSessionGoalStatus({ ...scope(), status: "active", now: now + 1_000 });
    const setB = now + 2_000;
    const untilB = now + 600_000;
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: untilB,
      kind: "duration",
      reason: "waiting for the deploy",
      now: setB,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs: untilB,
      setAtMs: setB,
      isEnabled: () => true,
      wake: () => true,
    });
    held.release();
    expect(await stalePass).toBe("stale");
    // No wake for the superseded instance, and the newer wait is untouched.
    expect(staleWakes).toEqual([]);
    expect(peekGoalWaitTimer(sessionKey)).toBe(untilB);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.reason).toBe(
      "waiting for the deploy",
    );
    cancelGoalWaitTimer(sessionKey);
  });

  it("never delivers a stored wait of an inactive goal and disarms its timer", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await seed();
    // A wait stored while active survives the transition to budget_limited; its
    // deadline is still in the future, yet an inactive goal must never be woken.
    await upsertSessionEntryCore(scope(), {
      goal: goalState({
        status: "budget_limited",
        wait: {
          untilMs: now + 600_000,
          reason: "waiting for CI",
          kind: "duration",
          setAtMs: now,
          waitCount: 1,
          totalWaitMs: 0,
        },
      }),
    } as SessionEntry);
    armGoalWaitTimer({
      sessionKey,
      untilMs: now + 600_000,
      setAtMs: now,
      fire: () => {},
    });
    const woken: unknown[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 1_000,
      wake: (input) => woken.push(input),
    });
    expect(outcome).toBe("inactive");
    expect(woken).toEqual([]);
    const stored = (await getSessionGoal({ ...scope(), persist: false })).goal;
    expect(stored?.status).toBe("budget_limited");
    // The wait is left in place for an explicit /goal resume to clear.
    expect(stored?.wait?.reason).toBe("waiting for CI");
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });

  it("never delivers a stored wait of a paused goal with a future deadline", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await seed();
    await upsertSessionEntryCore(scope(), {
      goal: goalState({
        status: "paused",
        wait: {
          untilMs: now + 600_000,
          reason: "waiting for CI",
          kind: "duration",
          setAtMs: now,
          waitCount: 1,
          totalWaitMs: 0,
        },
      }),
    } as SessionEntry);
    const woken: unknown[] = [];
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 1_000,
      wake: (input) => woken.push(input),
    });
    expect(outcome).toBe("inactive");
    expect(woken).toEqual([]);
    const stored = (await getSessionGoal({ ...scope(), persist: false })).goal;
    expect(stored?.status).toBe("paused");
    expect(stored?.wait?.reason).toBe("waiting for CI");
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});

// The armed timer outlives the run that armed it, so it must read the switch when
// it fires: an operator who turns the feature off leaves a stored wait inert (no
// suppression, no wake, the wait untouched), exactly as the ADR promises.
describe("goal wait timer switch at fire time", () => {
  const fixture = useTempSessionsFixture("openclaw-goal-wait-fire-");
  const sessionKey = "agent:main:test:goal-wait-fire";
  const scope = () => ({ sessionKey, storePath: fixture.storePath() });
  const enabledConfig = {
    agents: { defaults: { experimental: { goalWait: true } } },
  } as OpenClawConfig;
  const disabledConfig = {
    agents: { defaults: { experimental: { goalWait: false } } },
  } as OpenClawConfig;

  const seedWait = async (untilMs: number) => {
    await upsertSessionEntryCore(scope(), {
      sessionId: "session-fire",
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    } as SessionEntry);
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    const armed = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs,
      kind: "duration",
      reason: "waiting for CI",
      now: Date.now(),
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    return armed.status === "armed" ? armed.goal : goal;
  };

  const readWait = async () => (await getSessionGoal({ ...scope(), persist: false })).goal?.wait;

  afterEach(() => {
    disposeGoalWaitTimers();
    clearRuntimeConfigSnapshot();
  });

  it("does not wake after the switch was turned off, and leaves the wait stored", async () => {
    const untilMs = Date.now() + 200;
    await seedWait(untilMs);
    setRuntimeConfigSnapshot(enabledConfig);
    const woken: string[] = [];
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs,
      setAtMs: (await readWait())!.setAtMs,
      wake: (input) => {
        woken.push(input.wait.reason);
      },
    });
    // The operator disables the feature while the timer is already armed.
    setRuntimeConfigSnapshot(disabledConfig);
    await new Promise((resolve) => {
      setTimeout(resolve, 700);
    });
    expect(woken).toEqual([]);
    expect((await readWait())?.reason).toBe("waiting for CI");
    expect((await readWait())?.untilMs).toBe(untilMs);
  });

  it("wakes exactly once while the switch stays on", async () => {
    const untilMs = Date.now() + 200;
    await seedWait(untilMs);
    setRuntimeConfigSnapshot(enabledConfig);
    const woken: string[] = [];
    armGoalWaitForSession({
      sessionKey,
      storePath: fixture.storePath(),
      agentId: "main",
      untilMs,
      setAtMs: (await readWait())!.setAtMs,
      wake: (input) => {
        woken.push(input.wait.reason);
      },
    });
    await vi.waitFor(() => expect(woken).toEqual(["waiting for CI"]), { timeout: 4_000 });
    expect(await readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});
// The wake must survive the run that armed it. Two measured defects used to close
// this path for every session: the timer inherited the arming invocation's caller
// identity (its capture fence then rejected the wake once that run ended), and the
// stored wait was cleared before its wake was durably accepted.
describe("goal wait wake acceptance", () => {
  const fixture = useTempSessionsFixture("openclaw-goal-wait-accept-");
  const sessionKey = "agent:main:test:goal-wait-accept";
  const scope = () => ({ sessionKey, storePath: fixture.storePath() });

  const seedWait = async (untilMs: number) => {
    await upsertSessionEntryCore(scope(), {
      sessionId: "session-accept",
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    } as SessionEntry);
    const goal = await createSessionGoal({ ...scope(), objective: "ship it" });
    const armed = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs,
      kind: "duration",
      reason: "waiting for CI",
      now: Date.now(),
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    return armed.status === "armed" ? armed.goal : goal;
  };

  afterEach(() => {
    disposeGoalWaitTimers();
  });

  it("keeps the wait stored when the wake is not accepted, then wakes on retry", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    await seedWait(now + 1);
    const rejected = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 5_000,
      wake: () => false,
    });
    expect(rejected).toBe("unaccepted");
    const stillStored = (await getSessionGoal({ ...scope(), persist: false })).goal?.wait;
    expect(stillStored?.reason).toBe("waiting for CI");
    // The rejected pass re-arms a bounded retry; cancel it so the test owns the next attempt.
    cancelGoalWaitTimer(sessionKey);
    const accepted = await reconcileGoalWait({
      sessionKey,
      storePath: fixture.storePath(),
      enabled: true,
      now: now + 6_000,
      wake: () => true,
    });
    expect(accepted).toBe("woke");
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });

  it("does not clear a wait observed on another incarnation", async () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    const goal = await seedWait(now + 1);
    const cleared = await clearSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      expectedSetAtMs: now,
      expectedSessionId: "some-other-incarnation",
    });
    expect(cleared.cleared).toBe(false);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeDefined();
  });

  it("fires the deadline outside the arming invocation's caller identity", async () => {
    const untilMs = Date.now() + 200;
    const goal = await seedWait(untilMs);
    const observed: Array<unknown> = [];
    // The arming run owns an admitted caller identity; the timer is created inside it.
    await withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, () => {
      armGoalWaitForSession({
        sessionKey,
        storePath: fixture.storePath(),
        agentId: "main",
        untilMs,
        setAtMs: goal.wait!.setAtMs,
        // The switch is a separate concern here; this test proves the deadline
        // fires outside the arming invocation.
        isEnabled: () => true,
        wake: () => {
          observed.push(getGatewayToolCallerIdentity() ?? undefined);
          return true;
        },
      });
    });
    // The arming invocation is over before the deadline; the callback must not inherit it.
    expect(getGatewayToolCallerIdentity()).toBeUndefined();
    await vi.waitFor(() => expect(observed).toHaveLength(1), { timeout: 4_000 });
    expect(observed[0]).toBeUndefined();
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });
});
