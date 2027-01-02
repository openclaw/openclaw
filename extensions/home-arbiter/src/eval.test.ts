import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HomeTaskArbiter } from "./arbiter.js";

const SAMPLE_APP = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../test-fixtures/sample-app/test.mjs",
);

function scenario() {
  let counter = 0;
  const arbiter = new HomeTaskArbiter({
    idFactory: (prefix) => `${prefix}-${++counter}`,
    verifyEvidence: (_task, evidence) =>
      evidence.source === "test" &&
      evidence.checks.some((check) => check.includes("sample-app acceptance")),
  });
  const first = arbiter.request({
    requestId: "request-a",
    ownerId: "home",
    objective: "/new add feature A",
    scope: "sample-app",
    nextAction: "implement",
  });
  const duplicate = arbiter.request({
    requestId: "request-a",
    ownerId: "home",
    objective: "/new add feature A",
    scope: "sample-app",
    nextAction: "implement",
  });
  const unrelated = arbiter.request({
    requestId: "request-b",
    ownerId: "home",
    objective: "/new add feature B",
    scope: "sample-app",
    nextAction: "implement",
  });
  arbiter.transition(first.taskId, "queued");
  arbiter.reconcileDispatch("request-a", "started");
  const continuation = arbiter.request({
    requestId: "request-c",
    ownerId: "home",
    objective: "continue feature A",
    scope: "sample-app",
    nextAction: "test",
    existingTaskId: first.taskId,
  });
  arbiter.recordOperationalEvent("interruption");
  arbiter.recordOperationalEvent("overdue_return");
  const sample = spawnSync(process.execPath, [SAMPLE_APP], { encoding: "utf8" });
  expect(sample.status).toBe(0);
  arbiter.settle(first.taskId, {
    id: "evidence-a",
    kind: "completion",
    observedAt: 10,
    checks: [sample.stdout.trim()],
    verified: true,
    source: "test",
  });
  return { arbiter, first, duplicate, unrelated, continuation };
}

describe("home arbiter synthetic factory evaluation", () => {
  it("keeps one request one task, routes unrelated work to a new task, and reports verified delivery", () => {
    const result = scenario();
    expect(result.duplicate.taskId).toBe(result.first.taskId);
    expect(result.unrelated.action).toBe("sessions.create");
    expect(result.continuation).toMatchObject({ action: "steer", taskId: result.first.taskId });
    expect(result.arbiter.scorecard()).toMatchObject({
      requests: 3,
      duplicateStarts: 1,
      interruptions: 1,
      overdueReturns: 1,
      verifiedDeliveries: 1,
      deliveryRate: 1 / 3,
    });
  });

  it("preserves unknown dispatch outcomes for reconciliation instead of duplicating work", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: (prefix) => `${prefix}-unknown` });
    const dispatch = arbiter.request({
      requestId: "request-u",
      ownerId: "home",
      objective: "/new inspect",
      scope: "sample-app",
      nextAction: "inspect",
    });
    expect(arbiter.reconcileDispatch(dispatch.requestId, "unknown")).toEqual(dispatch);
    expect(arbiter.scorecard().duplicateStarts).toBe(0);
  });
});
