import { afterEach, describe, expect, it, vi } from "vitest";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  beginAgentRunPersonWait,
  MAX_AGENT_RUN_PERSON_WAIT_PAUSE_MS,
  observeAgentRunApprovalWait,
} from "./agent-run-approval-wait.js";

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

  it("pauses for questions to a person within one total cap, unlike approvals", () => {
    vi.useFakeTimers();
    const wait = observeAgentRunApprovalWait({ runId: "run-1", sessionId: "session-1" });
    try {
      const foreign = beginAgentRunPersonWait({ runId: "run-1", sessionId: "session-2" });
      const otherRun = beginAgentRunPersonWait({ runId: "other-run", sessionId: "session-1" });
      expect(wait.pending).toBe(false);
      foreign();
      otherRun();

      const first = beginAgentRunPersonWait({ runId: "run-1", sessionId: "session-1" });
      expect(wait.pending).toBe(true);
      vi.advanceTimersByTime(MAX_AGENT_RUN_PERSON_WAIT_PAUSE_MS - 1_000);
      first();
      first();
      expect(wait.pending).toBe(false);

      const forgotten = beginAgentRunPersonWait({ runId: "run-1", sessionId: "session-1" });
      expect(wait.pending).toBe(true);
      vi.advanceTimersByTime(999);
      expect(wait.pending).toBe(true);
      vi.advanceTimersByTime(1);
      expect(wait.pending).toBe(false);
      expect(wait.pausedMs).toBe(MAX_AGENT_RUN_PERSON_WAIT_PAUSE_MS);

      emitAgentEvent({
        runId: "run-1",
        sessionId: "session-1",
        stream: "lifecycle",
        data: { phase: "waiting-approval", approvalId: "approval-1" },
      });
      expect(wait.pending).toBe(true);
      forgotten();
      expect(wait.pending).toBe(true);
    } finally {
      wait.dispose();
    }
    expect(vi.getTimerCount()).toBe(0);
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
