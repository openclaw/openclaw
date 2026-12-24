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
  expect(closeParentWait).not.toHaveBeenCalled();
});

it("bounds a command flush that owns no reply operation", () => {
  vi.useFakeTimers();
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 5 } } } };
  const guard = startMemoryFlushStallGuard(
    { cfg },
    { provider: "deepseek", model: "deepseek-chat" },
    undefined,
  )!;
  const observers = guard.runObservers(new AbortController().signal);
  vi.advanceTimersByTime(4_000);
  observers.onMemoryFlushModelProgress();
  vi.advanceTimersByTime(4_999);
  expect(guard.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(guard.signal.aborted).toBe(true);
  expect(guard.stall?.message).toBe(
    "memory flush timed out on deepseek/deepseek-chat after 5s without output",
  );
  guard.stop();
});

it("reports a command flush to the turn's watchdog", () => {
  vi.useFakeTimers();
  const { progress, closeParentWait, beginWait, replyOperation } = makeMockWatchdog();
  const guard = startMemoryFlushStallGuard(
    { cfg: {}, watchdog: replyOperation.watchdog },
    {},
    undefined,
  )!;
  expect(beginWait).toHaveBeenCalledTimes(1);
  guard.runObservers(new AbortController().signal).onMemoryFlushModelProgress();
  expect(progress).toHaveBeenCalledWith("semantic", "memory_flush:model_output");
  guard.stop();
  expect(closeParentWait).toHaveBeenCalledTimes(1);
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
    expect(parent.snapshot().waits).toEqual([
      expect.objectContaining({
        kind: "deferred_maintenance",
        deadlineAtMs: 630_000,
      }),
    ]);
    vi.advanceTimersByTime(361_000);
    expect(parent.decide().action).not.toBe("stop");
    vi.advanceTimersByTime(239_000);
    expect(guard.signal.aborted).toBe(true);
    guard.stop();
    expect(parent.decide().action).toBe("observe");
    vi.advanceTimersByTime(SESSION_WATCHDOG_MAINTENANCE_GRACE_MS + 1);
    expect(parent.decide()).toMatchObject({ action: "stop", reason: "semantic_stall" });
  } finally {
    parent.close();
  }
});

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
    expect(parent.snapshot().waits).toEqual([
      expect.objectContaining({ kind: "deferred_maintenance", deadlineAtMs: 730_000 }),
    ]);
    vi.advanceTimersByTime(530_000);
    expect(parent.decide().action).not.toBe("stop");
    vi.advanceTimersByTime(70_000);
    expect(guard.signal.aborted).toBe(true);
    guard.stop();
  } finally {
    parent.close();
  }
});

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
    vi.advanceTimersByTime(400_000);
    guard.stop();
    expect(parent.snapshot().lastProgressReason).toBe("memory_flush:exited");
    expect(parent.decide().action).not.toBe("stop");
  } finally {
    parent.close();
  }
});
