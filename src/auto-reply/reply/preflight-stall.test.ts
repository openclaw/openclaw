import { afterEach, expect, it, vi } from "vitest";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import { createSessionControllerWatchdog } from "../../sessions/session-controller.watchdog.js";
import { startMemoryFlushStallGuard } from "./preflight-stall.js";

afterEach(() => {
  vi.useRealTimers();
});

function makeMockWatchdog() {
  const progress = vi.fn();
  const closeParentWait = vi.fn();
  const updateDeadline = vi.fn();
  const beginWait = vi.fn(() => ({ close: closeParentWait, updateDeadline }));
  return {
    progress,
    closeParentWait,
    updateDeadline,
    beginWait,
    replyOperation: { watchdog: { progress, beginWait } } as unknown as ReplyOperation,
  };
}

it("aborts a silent flush after the compaction window, measured from its last output", () => {
  vi.useFakeTimers();
  const mocks = makeMockWatchdog();
  const { progress, closeParentWait, updateDeadline, beginWait, replyOperation } = mocks;
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 5 } } } };
  expect(startMemoryFlushStallGuard({ cfg }, {}, undefined)).toBeUndefined();
  expect(beginWait).not.toHaveBeenCalled();
  const createdAt = Date.now();
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation },
    { provider: "openai", model: "gpt-main" },
    undefined,
  )!;
  expect(beginWait).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "deferred_maintenance",
      deadlineAtMs: createdAt + 5_000 + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS,
    }),
  );
  guard.setModel("ollama", "qwen-local");
  vi.advanceTimersByTime(4_000);
  const observers = guard.runObservers(new AbortController().signal);
  observers.onMemoryFlushModelProgress();
  expect(progress).toHaveBeenCalledWith("semantic", "memory_flush:model_output");
  // The refreshed silence window rearms the parent wait's deadline too.
  expect(updateDeadline).toHaveBeenCalledWith(
    Date.now() + 5_000 + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS,
  );
  vi.advanceTimersByTime(4_999);
  expect(guard.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(guard.signal.aborted).toBe(true);
  expect(guard.signal.reason).toBe(guard.stall);
  expect(guard.stall?.message).toBe(
    "memory flush timed out on ollama/qwen-local after 5s without output",
  );
  guard.stop();
  // The stalled flush failed open; the bounded wait stays live through its
  // grace so the recovery compaction or reply run can take over.
  expect(closeParentWait).not.toHaveBeenCalled();
});

it("hands the reply a fresh horizon when a flush completes without stalling", () => {
  vi.useFakeTimers();
  const mocks = makeMockWatchdog();
  const { progress, closeParentWait, replyOperation } = mocks;
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 60 } } } };
  const guard = startMemoryFlushStallGuard({ cfg, replyOperation }, {}, undefined)!;
  vi.advanceTimersByTime(1_000);
  guard.stop();
  expect(progress).toHaveBeenCalledWith("semantic", "memory_flush:exited");
  expect(closeParentWait).toHaveBeenCalledTimes(1);
});

// Regression for openclaw/openclaw#205566: a silent preflight memory flush on a
// slow local model must not let the waiting reply's 360 s semantic-stall floor
// cancel the turn before the bounded fail-open window can fire.
it("keeps the waiting reply alive through a silent preflight flush past the abort floor", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const parent = createSessionControllerWatchdog({
    startedAtMs: 0,
    isCurrent: () => true,
    readPhase: () => "active",
    requestStop: () => "blocked",
    expireCleanup: () => "blocked",
  });
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 600 } } } };
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation: { watchdog: parent } as unknown as ReplyOperation },
    { provider: "llama-cpp", model: "qwen-local" },
    undefined,
  )!;
  try {
    // The flush registered a bounded deferred-maintenance wait (600 s + 30 s grace).
    expect(parent.snapshot().waits).toEqual([
      expect.objectContaining({
        kind: "deferred_maintenance",
        deadlineAtMs: 630_000,
      }),
    ]);
    // Without the parent wait, the 360 s semantic-stall floor stops the turn here.
    vi.advanceTimersByTime(361_000);
    expect(parent.decide().action).not.toBe("stop");
    // The silent flush fails open at its window; only the optional flush dies.
    vi.advanceTimersByTime(239_000);
    expect(guard.signal.aborted).toBe(true);
    guard.stop();
    // The stalled flush keeps the wait live through its grace, so the recovery
    // compaction or reply run can register its own deadline without a gap.
    expect(parent.decide().action).toBe("observe");
    // The wait is a bounded backstop, never an open-ended mask.
    vi.advanceTimersByTime(SESSION_WATCHDOG_MAINTENANCE_GRACE_MS + 1);
    expect(parent.decide()).toMatchObject({ action: "stop", reason: "semantic_stall" });
  } finally {
    parent.close();
  }
});

// Review finding (P2): output deltas rearm the flush's silence timer, so the
// parent wait must track the refreshed window instead of cancelling the reply
// at the stale creation-time deadline.
it("refreshes the parent wait when flush output rearms the silence timer", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const parent = createSessionControllerWatchdog({
    startedAtMs: 0,
    isCurrent: () => true,
    readPhase: () => "active",
    requestStop: () => "blocked",
    expireCleanup: () => "blocked",
  });
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 600 } } } };
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation: { watchdog: parent } as unknown as ReplyOperation },
    { provider: "llama-cpp", model: "qwen-local" },
    undefined,
  )!;
  try {
    const flushSignal = new AbortController().signal;
    vi.advanceTimersByTime(100_000);
    guard.runObservers(flushSignal).onMemoryFlushModelProgress();
    // The wait deadline tracks the refreshed window (100 s + 600 s + 30 s).
    expect(parent.snapshot().waits).toEqual([
      expect.objectContaining({ kind: "deferred_maintenance", deadlineAtMs: 730_000 }),
    ]);
    // Past the stale creation-time deadline (630 s) the reply still observes.
    vi.advanceTimersByTime(530_000);
    expect(parent.decide().action).not.toBe("stop");
    // The refreshed silence timer still fails the flush open at t=700 s.
    vi.advanceTimersByTime(70_000);
    expect(guard.signal.aborted).toBe(true);
    guard.stop();
  } finally {
    parent.close();
  }
});

// Review finding (P2): a flush that exits without output before its window
// (for example a provider error) must not expose the expired pre-flush
// semantic deadline to the next watchdog tick.
it("preserves a fresh semantic horizon when a silent flush exits early", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const parent = createSessionControllerWatchdog({
    startedAtMs: 0,
    isCurrent: () => true,
    readPhase: () => "active",
    requestStop: () => "blocked",
    expireCleanup: () => "blocked",
  });
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 600 } } } };
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation: { watchdog: parent } as unknown as ReplyOperation },
    { provider: "llama-cpp", model: "qwen-local" },
    undefined,
  )!;
  try {
    // A provider error ends the flush at t=400 s with no output ever; the
    // pre-flush semantic deadline (360 s) has already passed by then.
    vi.advanceTimersByTime(400_000);
    guard.stop();
    expect(parent.snapshot().lastProgressReason).toBe("memory_flush:exited");
    expect(parent.decide().action).not.toBe("stop");
  } finally {
    parent.close();
  }
});
