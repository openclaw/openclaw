import { describe, expect, it } from "vitest";
import { applySessionGoalOperation, deriveSessionGoalStartId } from "./goals-operation-policy.js";
import type { SessionGoalOperation } from "./goals-operations.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const entry: SessionEntry = {
  sessionId: "session",
  updatedAt: 1,
  lifecycleRunId: "running-turn",
  totalTokens: 100,
  totalTokensFresh: true,
  goal: {
    schemaVersion: 1,
    id: "goal",
    objective: "Original",
    status: "active",
    createdAt: 1,
    updatedAt: 2,
    tokenStart: 100,
    tokensUsed: 12,
    tokenBudget: 50,
    continuationTurns: 3,
  },
};
const replace: SessionGoalOperation & { action: "replace" } = {
  operationId: "request",
  action: "replace",
  goalId: "goal",
  objective: "Replacement",
  expectedGoalUpdatedAt: 2,
};

/** Applies the operation, then applies it again to the result, as a retry would. */
function applyTwice(start: SessionEntry, operation: SessionGoalOperation) {
  const first = applySessionGoalOperation(start, operation, 10);
  const retried = applySessionGoalOperation({ ...start, goal: first.goal }, operation, 20);
  return { first, retried };
}

it("replaces a running goal's objective in one write and keeps its status and accounting", () => {
  expect(applySessionGoalOperation(entry, replace, 10)).toEqual({
    goal: { ...entry.goal, objective: "Replacement", updatedAt: 10, tokenStartFresh: true },
    changed: true,
  });
});

it("refuses a replacement made against an older goal revision", () => {
  const changed = { ...entry, goal: { ...entry.goal!, updatedAt: 5 } };
  expect(() => applySessionGoalOperation(changed, replace, 10)).toThrow(
    "Goal changed before replacement",
  );
});

describe("retried operations succeed without another write", () => {
  it.each<SessionGoalOperation>([
    { operationId: "op", action: "pause", goalId: "goal" },
    { operationId: "op", action: "edit", goalId: "goal", objective: "Edited" },
    { operationId: "op", action: "clear", goalId: "goal" },
    replace,
  ])("$action", (operation) => {
    const { first, retried } = applyTwice(entry, operation);
    expect(first.changed).toBe(true);
    expect(retried).toEqual({ goal: first.goal, changed: false });
  });

  it("resume", () => {
    const paused = { ...entry, goal: { ...entry.goal!, status: "paused" as const } };
    const { first, retried } = applyTwice(paused, {
      operationId: "op",
      action: "resume",
      goalId: "goal",
    });
    expect(first.goal?.status).toBe("active");
    expect(retried).toEqual({ goal: first.goal, changed: false });
  });

  it("start reuses the goal named by the same send", () => {
    const fresh = { ...entry, goal: undefined };
    const goalId = deriveSessionGoalStartId("session", "send-1");
    const { first, retried } = applyTwice(fresh, {
      operationId: "send-1",
      action: "start",
      goalId,
      objective: "Ship it",
    });
    expect(first.goal).toMatchObject({ id: goalId, objective: "Ship it", status: "active" });
    expect(retried).toEqual({ goal: first.goal, changed: false });
    expect(deriveSessionGoalStartId("session", "send-2")).not.toBe(goalId);
  });
});

it("refuses an operation aimed at a goal that was replaced", () => {
  const other = { ...entry, goal: { ...entry.goal!, id: "other" } };
  expect(() =>
    applySessionGoalOperation(other, { operationId: "op", action: "pause", goalId: "goal" }, 10),
  ).toThrow(expect.objectContaining({ code: "goal-rebound" }));
});

it("records a new status note when the status already holds", () => {
  const paused = {
    ...entry,
    goal: { ...entry.goal!, status: "paused" as const, lastStatusNote: "lunch" },
  };
  const pause = { operationId: "op", action: "pause", goalId: "goal" } as const;
  expect(applySessionGoalOperation(paused, { ...pause, note: "lunch" }, 10).changed).toBe(false);
  expect(applySessionGoalOperation(paused, pause, 10).changed).toBe(false);
  expect(applySessionGoalOperation(paused, { ...pause, note: "meeting" }, 10)).toMatchObject({
    goal: { status: "paused", lastStatusNote: "meeting" },
    changed: true,
  });
});
