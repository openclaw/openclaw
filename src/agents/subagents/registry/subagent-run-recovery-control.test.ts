import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { matchesRecoveryExecution } from "../../../config/sessions/session-entry-view.js";
import { useTempSessionsFixture } from "../../../config/sessions/test-helpers.js";
import { closeOpenClawStateDatabaseForTest } from "../../../state/openclaw-state-db.js";
import { resultsBeingRead } from "./subagent-delivery-state.js";
import {
  createSubagentStoreRunFixture,
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  checkpointActions,
  pendingRecoveryCheck,
  readRecoveryCheckpoint,
  retainedRecoveryReceipts,
  undispatchedFailureState,
} from "./subagent-run-recovery-control.js";
import { markSubagentsStopping } from "./subagent-stop-mark.js";

const fixture = useTempSessionsFixture("recovery-receipts-");
it("requires a positive lifecycle owner for a pause, not two absent IDs", () => {
  const session = { lifecycleRunId: "paused" };
  expect(matchesRecoveryExecution({}, "paused", false)).toBe(false);
  expect(matchesRecoveryExecution({ ...session, lastRunId: "replacement" }, "paused", false)).toBe(
    false,
  );
  expect(
    matchesRecoveryExecution({ ...session, activeWriterRunId: "sibling" }, "paused", false),
  ).toBe(false);
  expect(matchesRecoveryExecution(session, "paused", false)).toBe(true);
  expect(matchesRecoveryExecution({ lifecycleRunId: "next" }, "paused", false, "next")).toBe(true);
});
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.resolve(fixture.sessionsDir(), "../../.."));
});
afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

function failed(runId: string, changes: Partial<SubagentRunRecord> = {}) {
  return createSubagentStoreRunFixture({
    runId,
    taskRunId: runId,
    generation: 1,
    childSessionKey: "agent:main:subagent:" + runId,
    childSessionIdentity: { sessionId: "child-" + runId, lifecycleRevision: "revision" },
    expectsCompletionMessage: false,
    execution: { status: "terminal", endedAt: 200, outcome: { status: "error" } },
    endedReason: "subagent-error",
    delivery: { status: "not_required" },
    completion: { required: false },
    recovery: "undispatched",
    cleanupCompletedAt: 202,
    ...changes,
  });
}

it.each([
  { argument: "Progress saved.", receipt: "Progress saved.", expected: "Progress saved." },
  { argument: "  Progress saved.  ", receipt: "Progress saved.", expected: "Progress saved." },
  { argument: undefined, receipt: undefined, expected: undefined },
  { argument: "   ", receipt: undefined, expected: undefined },
  { wait: { wait_for: "message" }, argument: " ok ", receipt: "ok", expected: "ok" },
  { wait: { waitFor: " message " }, argument: undefined, receipt: undefined, expected: undefined },
  {
    wait: { waitFor: "other", wait_for: "message" },
    argument: undefined,
    receipt: undefined,
    expected: false,
  },
  { argument: "different", receipt: "Progress saved.", expected: false },
  { argument: 42, receipt: undefined, expected: false },
  { argument: undefined, receipt: 42, expected: false },
  { argument: "   ", receipt: "  ", expected: false },
])(
  "matches the yield tool arguments and receipt %#",
  ({ argument, receipt, expected, wait = { waitFor: "message" } }) => {
    const run = failed("pause", { model: "example/model" });
    const call = {
      type: "toolCall",
      id: "yield",
      name: "sessions_yield",
      arguments: {
        ...wait,
        ...(argument !== undefined ? { acknowledgment: argument } : {}),
      },
    };
    const assistant = { role: "assistant", provider: "example", model: "model", content: [call] };
    const result = {
      role: "toolResult",
      toolName: call.name,
      toolCallId: call.id,
      isError: false,
      details: { status: "yielded", ...(receipt !== undefined ? { acknowledgment: receipt } : {}) },
    };
    const check = () =>
      readRecoveryCheckpoint(run, {
        events: [assistant, result].map((message, seq) => ({
          event: { message: { ...message, __openclaw: { runId: run.runId } } },
          seq,
          eventSeq: seq,
        })),
        totalMessages: 2,
        newestContiguousEventCount: 2,
        scannedMessages: 2,
        serializedBytes: 500,
        snapshot: { indexedSeq: 1 },
      });
    expect(check()).toEqual(expected === false ? undefined : { acknowledgment: expected });
    result.toolCallId = "other";
    expect(check()).toBeUndefined();
  },
);

it("retains one original task and an unconfirmed claim across repeated SQLite opens", () => {
  const attempt = {
    action: "retry" as const,
    runId: "claimed",
    createdAt: 100,
    generation: 1,
    successorRunId: "next",
  };
  const paused = failed("later", {
    taskRunId: "original",
    generation: 2,
    recoveryAttempt: { ...attempt, runId: "original", successorRunId: "later" },
  });
  const rows = [
    {
      ...paused,
      recovery: "exhausted",
      recoveryReceipts: retainedRecoveryReceipts(paused),
      recoveryAttempt: {
        action: "resume",
        runId: "later",
        generation: 2,
        createdAt: paused.createdAt,
        successorRunId: "refused",
        admission: "rejected",
      },
    } satisfies SubagentRunRecord,
    failed("legacy", { recovery: undefined }),
    failed("stopped-before-cleanup", { cleanupCompletedAt: undefined, watchdogStopped: true }),
    failed("unconsumed"),
    failed("before-cleanup", { cleanupCompletedAt: undefined }),
    failed("claimed", { recovery: "retrying", recoveryAttempt: attempt }),
    failed("next", {
      taskRunId: "claimed",
      generation: 2,
      recovery: undefined,
      recoveryAttempt: attempt,
    }),
    failed("exhausted", { recovery: "exhausted" }),
    failed("cancelled", { endedReason: "subagent-killed" }),
    failed("unverified", { childSessionIdentity: undefined }),
    failed("timeout", {
      execution: { status: "terminal", endedAt: 200, outcome: { status: "timeout" } },
    }),
    failed("superseded", { generation: 2 }),
  ];
  saveSubagentRegistryToSqlite(new Map(rows.map((row) => [row.runId, row])));
  for (let pass = 0; pass < 2; pass++) {
    closeOpenClawStateDatabaseForTest();
    const restored = loadSubagentRegistryFromSqlite();
    expect(restored.size).toBe(rows.length);
    expect(restored.get("legacy")?.recovery).toBeUndefined();
    const later = restored.get("later")!;
    expect(pendingRecoveryCheck(later, "later")).toEqual({
      view: "predecessor",
      check: {
        target: { runId: "original", taskRunId: "original", generation: 1, createdAt: 100 },
        operation: "retry",
      },
    });
    expect(pendingRecoveryCheck(later, "unrelated")).toBeUndefined();
    expect(later.recoveryAttempt?.admission).toBe("rejected");
    expect(restored.get("claimed")?.recoveryAttempt).toEqual(attempt);
    const next = restored.get("next")!;
    const claimed = restored.get("claimed")!;
    const check = {
      operation: "retry",
      target: { taskRunId: "claimed", runId: "claimed", generation: 1, createdAt: 100 },
    };
    expect(pendingRecoveryCheck(claimed, "next")).toEqual({ view: "current", check });
    expect(pendingRecoveryCheck(next)).toEqual({ view: "predecessor", check });
    expect(pendingRecoveryCheck(next, "next")).toEqual({ view: "predecessor", check });
    expect(pendingRecoveryCheck(next, "claimed")).toEqual({ view: "predecessor", check });
    expect(pendingRecoveryCheck({ ...claimed, recovery: "resuming" })).toBeUndefined();
    expect(pendingRecoveryCheck({ ...claimed, generation: 2 })).toBeUndefined();
    expect(pendingRecoveryCheck({ ...claimed, createdAt: 101 })).toBeUndefined();
    expect(pendingRecoveryCheck({ ...next, generation: 1 })).toBeUndefined();
    expect(
      pendingRecoveryCheck({
        ...claimed,
        recoveryAttempt: { ...attempt, successorRunId: "claimed" },
      }),
    ).toBeUndefined();
    expect(pendingRecoveryCheck(claimed, "next ")).toBeUndefined();
    expect(pendingRecoveryCheck(next, "unrelated")).toBeUndefined();
    expect(pendingRecoveryCheck({ ...next, runId: "replacement" })).toBeUndefined();
    expect(
      pendingRecoveryCheck({ ...next, recoveryAttempt: { ...attempt, admission: "accepted" } }),
    ).toBeUndefined();
    for (const row of restored.values()) {
      expect(undispatchedFailureState(row) === "settling", row.runId).toBe(
        row.runId === "before-cleanup",
      );
      expect(checkpointActions(row), row.runId).toEqual(
        row.runId === "unconsumed" ? ["retry"] : [],
      );
    }
  }
});

it("withdraws a pause while Stop owns the task or the parent reads its notice", () => {
  const paused = failed("pause", {
    cleanupCompletedAt: undefined,
    execution: { status: "terminal", endedAt: 200 },
    endedReason: undefined,
    expectsCompletionMessage: true,
    pauseReason: "sessions_yield",
    waitForMessage: true,
    recovery: "checkpoint",
    delivery: { status: "pending" },
    pauseMessage: "Earlier progress",
  });
  expect(checkpointActions(paused, "Progress")).toEqual(["resume"]);
  resultsBeingRead.add(paused.runId);
  try {
    expect(checkpointActions(paused, "Progress")).toEqual([]);
  } finally {
    resultsBeingRead.delete(paused.runId);
  }
  const stop = markSubagentsStopping([paused], { exactRunSelection: true });
  try {
    stop.accept();
    expect(checkpointActions(paused, "Progress")).toEqual([]);
  } finally {
    stop.lift();
  }
});
