import { beforeEach, describe, expect, it } from "vitest";
import {
  clearSessionGoalWait,
  createSessionGoal,
  formatSessionGoalStatus,
  getSessionGoal,
  setSessionGoalWait,
  updateSessionGoalStatus,
} from "./goals.js";
import { loadSessionEntry, upsertSessionEntryCore } from "./session-accessor.js";
import { useTempSessionsFixture } from "./test-helpers.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "./types.js";

const BUDGET = { maxWaitCount: 3, maxTotalWaitMs: 12 * 60 * 60 * 1000 };

describe("session goal waits", () => {
  const fixture = useTempSessionsFixture("openclaw-goal-wait-");
  const sessionKey = "agent:main:test:goal-wait";
  const scope = () => ({ sessionKey, storePath: fixture.storePath() });
  const readEntry = () => loadSessionEntry(scope());
  const writeEntry = (entry: SessionEntry) => upsertSessionEntryCore(scope(), entry);

  const seed = (entry: Partial<SessionEntry> = {}) =>
    writeEntry({
      sessionId: "session-1",
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      ...entry,
    } as SessionEntry);

  const startGoal = async (objective = "ship the fix") => {
    await seed();
    return createSessionGoal({ ...scope(), objective });
  };

  beforeEach(() => {
    seed();
  });

  it("persists the wait on the goal and returns it from get_goal", async () => {
    const goal = await startGoal();
    const result = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: Date.parse("2026-12-12T18:00:00Z"),
      kind: "until",
      reason: "waiting for the deploy",
      expect: "deploy green",
      now: Date.parse("2026-12-12T12:00:00Z"),
      ...BUDGET,
    });
    expect(result.status).toBe("armed");
    if (result.status !== "armed") {
      throw new Error("expected an armed wait");
    }
    expect(result.goal.status).toBe("active");
    expect(result.goal.wait).toMatchObject({
      untilMs: Date.parse("2026-12-12T18:00:00Z"),
      reason: "waiting for the deploy",
      expect: "deploy green",
      kind: "until",
      setAtMs: Date.parse("2026-12-12T12:00:00Z"),
      waitCount: 1,
      totalWaitMs: 6 * 60 * 60 * 1000,
    });
    const snapshot = await getSessionGoal({ ...scope(), persist: false });
    expect(snapshot.goal?.wait?.reason).toBe("waiting for the deploy");
    expect(snapshot.goal?.waitCount).toBe(1);
    expect(snapshot.goal?.totalWaitMs).toBe(6 * 60 * 60 * 1000);
    expect(readEntry()?.goal?.objective).toBe("ship the fix");
  });

  it("refuses a second wait while one is stored, without touching it", async () => {
    const goal = await startGoal();
    const first = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting for CI",
      now: 1_000,
      ...BUDGET,
    });
    expect(first.status).toBe("armed");
    const refused = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 5_000,
      kind: "duration",
      reason: "waiting for the deploy",
      now: 2_000,
      ...BUDGET,
    });
    expect(refused).toMatchObject({
      status: "rejected",
      code: "goal-wait-already-armed",
      attentionRecorded: false,
      existingWait: { untilMs: 61_000, reason: "waiting for CI" },
    });
    // Exactly one wait per goal: the refusal is loud and changes nothing - same
    // instance, same counters, no attention marker and no budget spent.
    const snapshot = await getSessionGoal({ ...scope(), persist: false });
    expect(snapshot.goal?.wait).toMatchObject({
      setAtMs: 1_000,
      untilMs: 61_000,
      reason: "waiting for CI",
    });
    expect(snapshot.goal?.waitCount).toBe(1);
    expect(snapshot.goal?.totalWaitMs).toBe(60_000);
    expect(snapshot.goal?.lastWaitReason).toBe("waiting for CI");
    expect(snapshot.goal?.attention).toBeUndefined();
  });

  it("refuses a wait that repeats the previous reason", async () => {
    const goal = await startGoal();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 2_000,
      kind: "duration",
      reason: "CI is still running",
      now: 1_000,
      ...BUDGET,
    });
    await clearSessionGoalWait({ ...scope(), goalId: goal.id, now: 1_500 });
    const repeat = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 3_000,
      kind: "duration",
      reason: "CI is still running",
      now: 2_000,
      ...BUDGET,
    });
    expect(repeat).toMatchObject({ status: "rejected", code: "same-reason" });
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });

  it("refuses a wait beyond the count budget and stamps the marker once", async () => {
    const goal = await startGoal();
    const budget = { maxWaitCount: 1, maxTotalWaitMs: 24 * 60 * 60 * 1000 };
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "first wait",
      now: 1_000,
      ...budget,
    });
    await clearSessionGoalWait({ ...scope(), goalId: goal.id });
    const refused = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 122_000,
      kind: "duration",
      reason: "second wait",
      now: 2_000,
      ...budget,
    });
    expect(refused).toMatchObject({
      status: "rejected",
      code: "count-budget",
      attentionRecorded: true,
    });
    const snapshot = await getSessionGoal({ ...scope(), persist: false });
    expect(snapshot.goal?.wait).toBeUndefined();
    expect(snapshot.goal?.attention?.reason).toBe("wait-budget");
    const again = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 122_000,
      kind: "duration",
      reason: "third wait",
      now: 3_000,
      ...budget,
    });
    expect(again).toMatchObject({ attentionRecorded: false });
  });

  it("refuses a wait beyond the total time budget", async () => {
    const goal = await startGoal();
    const refused = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 601_000,
      kind: "duration",
      reason: "a long wait",
      now: 1_000,
      maxWaitCount: 3,
      maxTotalWaitMs: 300_000,
    });
    expect(refused).toMatchObject({ status: "rejected", code: "time-budget" });
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
  });

  it("clears the wait exactly once", async () => {
    const goal = await startGoal();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting",
      now: 1_000,
      ...BUDGET,
    });
    const first = await clearSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      expectedSetAtMs: 1_000,
      expectedUntilMs: 61_000,
    });
    expect(first.cleared).toBe(true);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait).toBeUndefined();
    const second = await clearSessionGoalWait({ ...scope(), goalId: goal.id });
    expect(second.cleared).toBe(false);
  });

  it("confines the clear to the observed wait", async () => {
    const goal = await startGoal();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting",
      now: 1_000,
      ...BUDGET,
    });
    const stale = await clearSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      expectedSetAtMs: 999,
    });
    expect(stale.cleared).toBe(false);
    expect((await getSessionGoal({ ...scope(), persist: false })).goal?.wait?.setAtMs).toBe(1_000);
  });

  it("clears the wait on every status transition and resets the budget on resume", async () => {
    const goal = await startGoal();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting",
      now: 1_000,
      ...BUDGET,
    });
    const paused = await updateSessionGoalStatus({ ...scope(), status: "paused", now: 2_000 });
    expect(paused.wait).toBeUndefined();
    expect(paused.waitCount).toBe(1);
    const resumed = await updateSessionGoalStatus({ ...scope(), status: "active", now: 3_000 });
    expect(resumed.status).toBe("active");
    expect(resumed.waitCount).toBe(0);
    expect(resumed.totalWaitMs).toBe(0);
    expect(resumed.lastWaitReason).toBeUndefined();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting",
      now: 4_000,
      ...BUDGET,
    });
    const completed = await updateSessionGoalStatus({ ...scope(), status: "complete", now: 5_000 });
    expect(completed.wait).toBeUndefined();
  });

  it("refuses to arm a wait on a goal that is not active", async () => {
    const goal = await startGoal();
    await updateSessionGoalStatus({ ...scope(), status: "blocked", note: "no access", now: 2_000 });
    const refused = await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: 61_000,
      kind: "duration",
      reason: "waiting",
      now: 3_000,
      ...BUDGET,
    });
    expect(refused).toMatchObject({ status: "rejected", code: "goal-not-active" });
  });

  it("renders the waiting line for the operator", async () => {
    const goal = await startGoal();
    await setSessionGoalWait({
      ...scope(),
      goalId: goal.id,
      untilMs: Date.parse("2026-12-12T18:00:00Z"),
      kind: "until",
      reason: "waiting for CI",
      now: Date.parse("2026-12-12T12:00:00Z"),
      ...BUDGET,
    });
    const snapshot = await getSessionGoal({ ...scope(), persist: false });
    const rendered = formatSessionGoalStatus(snapshot.goal);
    expect(rendered).toContain("Waiting until 2026-12-12T18:00:00.000Z — waiting for CI");
    expect(rendered).toContain("waited: 1x / total 6h");
  });
});
