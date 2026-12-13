import { describe, expect, it } from "vitest";
import { SessionTurnHealthWindow } from "./session-turn-health.js";

describe("session turn health", () => {
  it("deduplicates terminal signals, discards superseded attempts, and expires the five-minute boundary", () => {
    const window = new SessionTurnHealthWindow();
    const scope = { runId: "duplicate", ts: 1000, durationMs: 2000 };
    window.record({ ...scope, type: "run.completed", outcome: "error", seq: 2 });
    window.record({
      ...scope,
      type: "harness.run.error",
      harnessId: "fixture",
      phase: "send",
      errorCategory: "other",
      seq: 1,
    });
    window.record({
      ...scope,
      type: "message.processed",
      channel: "web",
      outcome: "error",
      seq: 3,
    });
    window.record({ ...scope, type: "run.completed", runId: "retry", outcome: "error", seq: 4 });
    window.record({
      ...scope,
      type: "run.completed",
      runId: "retry",
      outcome: "completed",
      ts: 1001,
      durationMs: 25,
      seq: 5,
    });
    window.record({
      ...scope,
      type: "run.completed",
      runId: "cancelled",
      outcome: "aborted",
      seq: 6,
    });
    window.record({
      ...scope,
      type: "message.processed",
      channel: "web",
      runId: "retry",
      outcome: "completed",
      answerDelivered: true,
      ts: 1001,
      durationMs: 100,
      seq: 7,
    });
    expect(window.snapshot(300999)).toEqual({
      turnErrors: 1,
      replyLatency: { p95Ms: 100, sampleCount: 1 },
    });
    expect(window.snapshot(301000)).toEqual({
      turnErrors: 0,
      replyLatency: { p95Ms: 100, sampleCount: 1 },
    });
    expect(window.snapshot(301001)).toEqual({
      turnErrors: 0,
      replyLatency: { p95Ms: null, sampleCount: 0 },
    });
  });

  it("drops a provisional latency on a skipped receipt without erasing another run's error", () => {
    const window = new SessionTurnHealthWindow();
    const run = { type: "run.completed", ts: 100, durationMs: 50 } as const;
    const skip = {
      type: "message.processed",
      ts: 101,
      channel: "telegram",
      outcome: "skipped",
    } as const;
    window.record({ ...run, outcome: "completed", runId: "skipped", seq: 1 });
    window.record({ ...run, outcome: "error", runId: "failed", seq: 2 });
    window.record({ ...skip, runId: "skipped", seq: 3 });
    window.record({ ...skip, runId: "failed", seq: 4 });
    expect(window.snapshot(102)).toEqual({
      turnErrors: 1,
      replyLatency: { p95Ms: null, sampleCount: 0 },
    });
  });

  it("removes only the provisional reply sample when a channel transform suppresses delivery", () => {
    const window = new SessionTurnHealthWindow();
    const run = { type: "run.completed", outcome: "completed", ts: 100, durationMs: 25 } as const;
    const receipt = {
      type: "message.processed",
      outcome: "completed",
      channel: "telegram",
      ts: 200,
    } as const;
    window.record({ ...run, runId: "delivered", seq: 1 });
    window.record({
      ...receipt,
      answerDelivered: true,
      runId: "delivered",
      durationMs: 75,
      seq: 2,
    });
    window.record({ ...run, runId: "suppressed", seq: 3 });
    expect(window.snapshot(200).replyLatency.sampleCount).toBe(2);
    window.record({
      ...receipt,
      runId: "suppressed",
      durationMs: 900,
      seq: 4,
      reason: "channel_transform",
    });
    expect(window.snapshot(200)).toEqual({
      turnErrors: 0,
      replyLatency: { p95Ms: 75, sampleCount: 1 },
    });
  });

  it("keeps a harness failure through an aborted or blocked attempt until a completed retry", () => {
    const window = new SessionTurnHealthWindow();
    const scope = { runId: "retry", ts: 100, durationMs: 24 };
    window.record({
      ...scope,
      type: "harness.run.error",
      harnessId: "test",
      errorCategory: "test",
      phase: "send",
      seq: 1,
    });
    for (const [i, outcome] of (["aborted", "blocked"] as const).entries()) {
      window.record({ ...scope, type: "run.completed", outcome, seq: i + 2 });
      expect(window.snapshot(101)).toEqual({
        turnErrors: 1,
        replyLatency: { p95Ms: null, sampleCount: 0 },
      });
    }
    window.record({ ...scope, type: "run.completed", outcome: "completed", seq: 4 });
    expect(window.snapshot(101)).toEqual({
      turnErrors: 0,
      replyLatency: { p95Ms: 24, sampleCount: 1 },
    });
  });

  it("accepts a delayed harness error across interruptions, but not across a completed retry", () => {
    const window = new SessionTurnHealthWindow();
    const runId = "retry";
    const error = {
      type: "harness.run.error",
      harnessId: "fixture",
      phase: "send",
      errorCategory: "other",
      durationMs: 1,
      runId,
      ts: 100,
    } as const;
    window.terminal(runId, { outcome: "interrupted", at: 100, seq: 3 });
    window.record({ ...error, seq: 2 });
    expect(window.snapshot(101).turnErrors).toBe(1);
    window.terminal(runId, { outcome: "completed", at: 100, seq: 5, durationMs: 25 });
    window.terminal(runId, { outcome: "interrupted", at: 100, seq: 6 });
    window.record({ ...error, seq: 4 });
    expect(window.snapshot(101)).toEqual({
      turnErrors: 0,
      replyLatency: { p95Ms: null, sampleCount: 0 },
    });
  });

  it("evicts the oldest turns at capacity, and uses nearest-rank p95 only for successes", () => {
    const window = new SessionTurnHealthWindow(21);
    window.terminal("evicted", { at: 1, seq: 1, outcome: "error" });
    for (let i = 1; i <= 20; i++) {
      window.terminal(String(i), { at: i + 1, seq: i + 1, outcome: "completed", durationMs: i });
    }
    window.terminal("missing-stop", { at: 22, seq: 22, outcome: "error", durationMs: 500 });
    window.terminal("", { at: 23, seq: 23, outcome: "error" });
    expect(window.snapshot(30)).toEqual({
      turnErrors: 1,
      replyLatency: { p95Ms: 19, sampleCount: 20 },
    });
  });
});
