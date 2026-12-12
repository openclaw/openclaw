import { beforeEach, describe, expect, it } from "vitest";
import {
  createSessionGoal,
  getSessionGoal,
  setSessionGoalWait,
} from "../../config/sessions/goals.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import { reconcileGoalWaitsForStore } from "./goal-wait-startup.js";
import { cancelGoalWaitTimer, disposeGoalWaitTimers, peekGoalWaitTimer } from "./goal-wait.js";

// The in-process timer never survives a restart; the persisted wait does. This
// suite simulates the restart (torn-down timers, intact store) and proves the
// production startup reconciler wakes a missed deadline exactly once and
// re-arms the timer for every wait still in the future.
describe("goal wait startup reconciliation", () => {
  const fixture = useTempSessionsFixture("openclaw-goal-wait-startup-");
  const dueKey = "agent:main:test:goal-wait-startup-due";
  const pendingKey = "agent:main:test:goal-wait-startup-pending";
  // Deadlines are relative to the live clock so the re-armed timer is a real
  // future delay; `now` is the clock the reconciliation pass is handed.
  const base = Date.now();
  const now = base + 5_000;
  const storePath = () => fixture.storePath();

  const seed = (sessionKey: string, sessionId: string) =>
    upsertSessionEntryCore({ sessionKey, storePath: storePath() }, {
      sessionId,
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    } as SessionEntry);

  const armWait = async (sessionKey: string, untilMs: number, at = now - 10_000) => {
    const goal = await createSessionGoal({
      sessionKey,
      storePath: storePath(),
      objective: `wait on ${sessionKey}`,
    });
    await setSessionGoalWait({
      sessionKey,
      storePath: storePath(),
      goalId: goal.id,
      untilMs,
      kind: "duration",
      reason: "waiting for CI",
      now: at,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
  };

  const pendingUntil = base + 600_000;
  const dueUntil = base - 1_000;

  const armBoth = async () => {
    await seed(dueKey, "session-due");
    await armWait(dueKey, dueUntil);
    await seed(pendingKey, "session-pending");
    await armWait(pendingKey, pendingUntil);
  };

  beforeEach(() => {
    disposeGoalWaitTimers();
  });

  it("restores a restart: one wake for the missed deadline, a timer for the pending wait", async () => {
    await armBoth();
    // A restart drops every process-local timer; the stored waits stay untouched.
    disposeGoalWaitTimers();
    expect(peekGoalWaitTimer(dueKey)).toBeUndefined();
    expect(peekGoalWaitTimer(pendingKey)).toBeUndefined();
    const woken: string[] = [];
    const outcome = await reconcileGoalWaitsForStore({
      storePath: storePath(),
      agentId: "main",
      enabled: true,
      now: now,
      wake: (input) => woken.push(input.wait.reason),
    });
    expect(outcome).toEqual({ scanned: 2, pending: 1, woke: 1 });
    expect(woken).toEqual(["waiting for CI"]);
    expect(
      (await getSessionGoal({ sessionKey: dueKey, storePath: storePath(), persist: false })).goal
        ?.wait,
    ).toBeUndefined();
    expect(peekGoalWaitTimer(pendingKey)).toBe(pendingUntil);
    cancelGoalWaitTimer(pendingKey);
  });

  it("never double-wakes: a second pass finds no due wait", async () => {
    await armBoth();
    const woken: string[] = [];
    const wake = (input: { wait: { reason: string } }) => woken.push(input.wait.reason);
    await reconcileGoalWaitsForStore({
      storePath: storePath(),
      agentId: "main",
      enabled: true,
      now,
      wake,
    });
    const second = await reconcileGoalWaitsForStore({
      storePath: storePath(),
      agentId: "main",
      enabled: true,
      now: now + 1_000,
      wake,
    });
    expect(second).toEqual({ scanned: 1, pending: 1, woke: 0 });
    expect(woken).toHaveLength(1);
    cancelGoalWaitTimer(pendingKey);
  });

  it("changes nothing while the switch is off", async () => {
    await armBoth();
    const woken: string[] = [];
    const outcome = await reconcileGoalWaitsForStore({
      storePath: storePath(),
      agentId: "main",
      enabled: false,
      now,
      wake: (input) => woken.push(input.wait.reason),
    });
    expect(outcome).toEqual({ scanned: 0, pending: 0, woke: 0 });
    expect(woken).toEqual([]);
    expect(peekGoalWaitTimer(dueKey)).toBeUndefined();
    expect(
      (await getSessionGoal({ sessionKey: dueKey, storePath: storePath(), persist: false })).goal
        ?.wait?.setAtMs,
    ).toBe(now - 10_000);
  });
});
