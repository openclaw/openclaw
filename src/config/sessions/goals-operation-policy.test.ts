import { expect, it } from "vitest";
import { applySessionGoalOperation } from "./goals-operation-policy.js";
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
  issuedAtMs: 1,
  requestFingerprint: "immutable-decision",
  action: "replace",
  goalId: "goal",
  objective: "Replacement",
  expectedGoalUpdatedAt: 2,
};

it("replaces a running goal's objective in one write and keeps its status and accounting", () => {
  expect(applySessionGoalOperation(entry, replace, 10)).toEqual({
    ...entry.goal,
    objective: "Replacement",
    updatedAt: 10,
    tokenStartFresh: true,
  });
});

it("refuses a replacement made against an older goal revision", () => {
  const changed = { ...entry, goal: { ...entry.goal!, updatedAt: 5 } };
  expect(() => applySessionGoalOperation(changed, replace, 10)).toThrow(
    "Goal changed before replacement",
  );
});
