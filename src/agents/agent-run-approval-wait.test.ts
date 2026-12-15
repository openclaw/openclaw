import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { emitAgentEvent, onAgentEvent } from "../infra/agent-events.js";
import { observeAgentRunApprovalWait, waitForAgentRunApproval } from "./agent-run-approval-wait.js";

describe("waitForAgentRunApproval", () => {
  it("marks the run as waiting for the whole wait, also one that fails", async () => {
    const run = { runId: "run-wait", sessionKey: "agent:main:wait", sessionId: "session-wait" };
    const events: unknown[] = [];
    const stop = onAgentEvent(({ runId, stream, sessionKey, sessionId, data }) =>
      events.push({ runId, stream, sessionKey, sessionId, data }),
    );
    const observed = observeAgentRunApprovalWait(run);
    const failure = new Error("approval route failed");
    const answer = createDeferred<never>();
    try {
      const waiting = waitForAgentRunApproval(
        { ...run, approvalId: "approval-1", toolCallId: "tool-1" },
        () => answer.promise,
      );
      await setImmediate();
      expect(observed.pending).toBe(true);
      answer.reject(failure);
      await expect(waiting).rejects.toBe(failure);
      expect(observed.pending).toBe(false);
      expect(events).toEqual(
        ["waiting-approval", "approval-resolved"].map((phase) => ({
          runId: run.runId,
          sessionKey: run.sessionKey,
          sessionId: run.sessionId,
          stream: "lifecycle",
          data: { phase, approvalId: "approval-1", toolCallId: "tool-1" },
        })),
      );
      events.length = 0;
      await expect(waitForAgentRunApproval({ approvalId: "no-run" }, async () => 1)).resolves.toBe(
        1,
      );
      expect(events).toEqual([]);
    } finally {
      observed.dispose();
      stop();
    }
  });
});

describe("observeAgentRunApprovalWait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts overlapping approvals once, ignores foreign sessions, and supports per-call baselines", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const wait = observeAgentRunApprovalWait({ runId: "run-1", sessionId: "session-1" });
    const event = (phase: string, approvalId: string, sessionId = "session-1") =>
      emitAgentEvent({
        runId: "run-1",
        sessionId,
        stream: "lifecycle",
        data: { phase, approvalId },
      });
    try {
      emitAgentEvent({
        runId: "other-run",
        sessionId: "session-1",
        stream: "lifecycle",
        data: { phase: "waiting-approval", approvalId: "other-run-approval" },
      });
      expect(wait.pending).toBe(false);
      event("waiting-approval", "foreign", "session-2");
      expect(wait.pending).toBe(false);
      event("waiting-approval", "first");
      vi.advanceTimersByTime(5000);
      const baseline = wait.pausedMs;
      event("waiting-approval", "second");
      vi.advanceTimersByTime(200);
      event("approval-resolved", "first");
      expect(wait.pending).toBe(true);
      vi.advanceTimersByTime(300);
      event("approval-resolved", "second");
      expect(wait.pending).toBe(false);
      expect(wait.pausedMs - baseline).toBe(500);
      vi.advanceTimersByTime(100);
      expect(wait.pausedMs - baseline).toBe(500);
    } finally {
      wait.dispose();
    }
    event("waiting-approval", "after-dispose");
    expect(wait.pending).toBe(false);
  });

  it("does not report a negative pause when the wall clock rolls back", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(100);
    const wait = observeAgentRunApprovalWait({ runId: "run-1", sessionId: "session-1" });

    emitAgentEvent({
      runId: "run-1",
      sessionId: "session-1",
      stream: "lifecycle",
      data: { phase: "waiting-approval", approvalId: "approval-1" },
    });
    vi.advanceTimersByTime(25);
    vi.setSystemTime(50);
    emitAgentEvent({
      runId: "run-1",
      sessionId: "session-1",
      stream: "lifecycle",
      data: { phase: "approval-resolved", approvalId: "approval-1" },
    });

    expect(wait.pausedMs).toBe(25);
    wait.dispose();
  });
});
