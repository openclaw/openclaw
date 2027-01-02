import { describe, expect, it } from "vitest";
import { HomeTaskArbiter, classifyTaskIntent } from "./arbiter.js";

const ids = (() => {
  let n = 0;
  return (prefix: string) => `${prefix}-${++n}`;
})();

describe("home task arbiter", () => {
  it("classifies explicit continuation and new-task commands without guessing ambiguous prompts", () => {
    expect(classifyTaskIntent("continue the current implementation")).toBe("continue");
    expect(classifyTaskIntent("/new build an unrelated feature")).toBe("new_task");
    expect(classifyTaskIntent("please help with this")).toBe("unknown");
  });

  it("creates one task session for a new request and makes retries idempotent", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const first = arbiter.request({
      requestId: "r1",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    const retry = arbiter.request({
      requestId: "r1",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    expect(first.action).toBe("sessions.create");
    expect(retry).toEqual(first);
    expect(arbiter.snapshot().tasks).toHaveLength(1);
  });

  it("keeps continuation on the existing task and refuses terminal or foreign tasks", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r2",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    arbiter.transition(created.taskId, "queued");
    expect(
      arbiter.request({
        requestId: "r3",
        ownerId: "home",
        objective: "continue",
        scope: "repo",
        nextAction: "finish",
        existingTaskId: created.taskId,
      }).action,
    ).toBe("steer");
    expect(() =>
      arbiter.request({
        requestId: "r4",
        ownerId: "other",
        objective: "continue",
        scope: "repo",
        nextAction: "finish",
        existingTaskId: created.taskId,
      }),
    ).toThrow(/owner mismatch/);
  });

  it("does not poison a request id after a rejected continuation", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r14-base",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    expect(() =>
      arbiter.request({
        requestId: "r14",
        ownerId: "other",
        objective: "continue",
        scope: "repo",
        nextAction: "finish",
        existingTaskId: created.taskId,
      }),
    ).toThrow(/owner mismatch/);
    expect(
      arbiter.request({
        requestId: "r14",
        ownerId: "home",
        objective: "continue",
        scope: "repo",
        nextAction: "finish",
        existingTaskId: created.taskId,
      }).action,
    ).toBe("steer");
  });

  it("rejects a retry whose objective, owner or scope drifts from the original request", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    arbiter.request({
      requestId: "drift",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "test",
    });
    expect(() =>
      arbiter.request({
        requestId: "drift",
        ownerId: "home",
        objective: "/new build Y",
        scope: "repo",
        nextAction: "test",
      }),
    ).toThrow(/request drift/);
  });

  it("does not report completion from a successful turn without verified acceptance evidence", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r5",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "test",
    });
    arbiter.transition(created.taskId, "queued");
    arbiter.reconcileDispatch("r5", "started");
    expect(() =>
      arbiter.settle(created.taskId, {
        id: "e1",
        kind: "completion",
        observedAt: 1,
        checks: [],
        verified: true,
        source: "session",
      }),
    ).toThrow(/acceptance check/);
    expect(arbiter.snapshot().tasks[0]?.state).toBe("working");
  });

  it("settles once, deduplicates evidence, and round-trips a durable snapshot", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids, verifyEvidence: () => true });
    const created = arbiter.request({
      requestId: "r6",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "test",
    });
    arbiter.transition(created.taskId, "queued");
    arbiter.reconcileDispatch("r6", "started");
    const evidence = {
      id: "e2",
      kind: "completion" as const,
      observedAt: 2,
      checks: ["focused tests pass"],
      verified: true,
      source: "test" as const,
    };
    const completed = arbiter.settle(created.taskId, evidence);
    expect(completed.state).toBe("completed");
    expect(arbiter.settle(created.taskId, evidence)).toEqual(completed);
    const restored = new HomeTaskArbiter({ idFactory: ids });
    restored.restore(arbiter.snapshot());
    expect(restored.snapshot()).toEqual(arbiter.snapshot());
  });

  it("persists not_started reconciliation and does not retry it as a new dispatch", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r11",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    expect(arbiter.reconcileDispatch("r11", "not_started").action).toBe("none");
    expect(
      arbiter.request({
        requestId: "r11",
        ownerId: "home",
        objective: "/new build X",
        scope: "repo",
        nextAction: "implement",
      }).action,
    ).toBe("none");
    expect(arbiter.snapshot().tasks[0]?.taskId).toBe(created.taskId);
  });

  it("persists started reconciliation so an idempotent retry sees the working state", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r13",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    const started = arbiter.reconcileDispatch("r13", "started");
    expect(started.state).toBe("working");
    expect(
      arbiter.request({
        requestId: "r13",
        ownerId: "home",
        objective: "/new build X",
        scope: "repo",
        nextAction: "implement",
      }),
    ).toMatchObject({ taskId: created.taskId, state: "working" });
  });

  it("reconciles a continuation start and persists its working state", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r15-base",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    const continuation = arbiter.request({
      requestId: "r15",
      ownerId: "home",
      objective: "continue",
      scope: "repo",
      nextAction: "test",
      existingTaskId: created.taskId,
    });
    expect(arbiter.reconcileDispatch(continuation.requestId, "started").state).toBe("working");
    expect(
      arbiter.request({
        requestId: "r15",
        ownerId: "home",
        objective: "continue",
        scope: "repo",
        nextAction: "test",
        existingTaskId: created.taskId,
      }).state,
    ).toBe("working");
  });

  it("does not retry an unknown sessions.create result", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r7",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "implement",
    });
    expect(arbiter.reconcileDispatch("r7", "unknown")).toEqual(created);
    expect(arbiter.snapshot().tasks[0]?.state).toBe("requested");
  });
  it("does not retire an old task until its replacement is accepted", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const oldTask = arbiter.request({
      requestId: "r8",
      ownerId: "home",
      objective: "/new old",
      scope: "repo",
      nextAction: "wait",
    });
    arbiter.transition(oldTask.taskId, "queued");
    arbiter.reconcileDispatch("r8", "started");
    const replacement = arbiter.request({
      requestId: "r9",
      ownerId: "home",
      objective: "/new replacement",
      scope: "repo",
      nextAction: "start",
    });
    expect(() => arbiter.replace(oldTask.taskId, replacement.taskId, "home")).toThrow(/accepted/);
    expect(arbiter.snapshot().tasks.find((task) => task.taskId === oldTask.taskId)?.state).toBe(
      "working",
    );
    arbiter.transition(replacement.taskId, "queued");
    expect(arbiter.replace(oldTask.taskId, replacement.taskId, "home").oldTask.state).toBe(
      "cancelled",
    );
  });

  it("fails closed when no trusted evidence verifier is configured", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids });
    const created = arbiter.request({
      requestId: "r12",
      ownerId: "home",
      objective: "/new build",
      scope: "repo",
      nextAction: "test",
    });
    arbiter.transition(created.taskId, "queued");
    arbiter.reconcileDispatch("r12", "started");
    expect(() =>
      arbiter.settle(created.taskId, {
        id: "e12",
        kind: "completion",
        observedAt: 12,
        checks: ["test"],
        verified: true,
        source: "gateway",
      }),
    ).toThrow(/trusted evidence verifier/);
  });

  it("produces a scorecard for duplicate starts, interruptions, overdue returns and verified delivery", () => {
    const arbiter = new HomeTaskArbiter({ idFactory: ids, verifyEvidence: () => true });
    const created = arbiter.request({
      requestId: "r10",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "test",
    });
    arbiter.request({
      requestId: "r10",
      ownerId: "home",
      objective: "/new build X",
      scope: "repo",
      nextAction: "test",
    });
    arbiter.recordOperationalEvent("interruption");
    arbiter.recordOperationalEvent("overdue_return");
    arbiter.transition(created.taskId, "queued");
    arbiter.reconcileDispatch("r10", "started");
    arbiter.settle(created.taskId, {
      id: "e10",
      kind: "completion",
      observedAt: 10,
      checks: ["test"],
      verified: true,
      source: "test",
    });
    expect(arbiter.scorecard()).toEqual({
      requests: 1,
      duplicateStarts: 1,
      interruptions: 1,
      overdueReturns: 1,
      verifiedDeliveries: 1,
      deliveryRate: 1,
    });
  });
});
