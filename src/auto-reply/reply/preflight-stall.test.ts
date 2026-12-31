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

it.each([
  { mode: "preflight", backgroundMaintenance: undefined },
  { mode: "background", backgroundMaintenance: true },
] as const)(
  "refreshes the parent wait for a $mode flush with output",
  ({ backgroundMaintenance }) => {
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
      {
        cfg,
        backgroundMaintenance,
        replyOperation: { watchdog: parent } as unknown as ReplyOperation,
      },
      { provider: "llama-cpp", model: "qwen-local" },
      undefined,
    )!;
    try {
      const flushSignal = new AbortController().signal;
      vi.advanceTimersByTime(100_000);
      guard.runObservers(flushSignal).onMemoryFlushModelProgress();
      const deadline = 700_000 + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
      expect(parent.snapshot().waits).toEqual([
        expect.objectContaining({ kind: "deferred_maintenance", deadlineAtMs: deadline }),
      ]);
      const abortAt = deadline - SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
      vi.advanceTimersByTime(abortAt - Date.now() - 1);
      expect(guard.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(guard.signal.aborted).toBe(true);
      vi.advanceTimersByTime(SESSION_WATCHDOG_MAINTENANCE_GRACE_MS - 1);
      expect(parent.decide().action).not.toBe("stop");
      guard.stop();
    } finally {
      parent.close();
    }
  },
);

it("caps the background wait and its cleanup grace even with continuous output", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { replyOperation, updateDeadline } = makeMockWatchdog();
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 5 } } } };
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation, backgroundMaintenance: true },
    { provider: "ollama", model: "qwen-local" },
    undefined,
  );
  const observers = guard.runObservers(guard.signal);
  for (let elapsed = 4; elapsed <= 12; elapsed += 4) {
    vi.advanceTimersByTime(4_000);
    observers.onMemoryFlushModelProgress();
  }
  expect(updateDeadline).toHaveBeenLastCalledWith(15_000 + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS);
  vi.advanceTimersByTime(2_999);
  expect(guard.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(guard.signal.aborted).toBe(true);
  expect(guard.stall?.message).toContain("after 15s");
  guard.stop();
});

it.each([240_000, -240_000])(
  "keeps the background ceiling after a wall clock adjustment of %i ms",
  (adjustment) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { replyOperation, updateDeadline } = makeMockWatchdog();
    const guard = startMemoryFlushStallGuard(
      {
        cfg: { agents: { defaults: { compaction: { timeoutSeconds: 20 } } } },
        replyOperation,
        backgroundMaintenance: true,
      },
      { provider: "ollama", model: "qwen-local" },
      undefined,
    );
    const observers = guard.runObservers(guard.signal);
    vi.advanceTimersByTime(15_000);
    vi.setSystemTime(Date.now() + adjustment);
    observers.onMemoryFlushModelProgress();
    vi.advanceTimersByTime(15_000);
    expect(guard.signal.aborted).toBe(false);
    expect(updateDeadline).toHaveBeenLastCalledWith(
      Date.now() + 5_000 + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS,
    );
    observers.onMemoryFlushModelProgress();
    vi.advanceTimersByTime(15_000);
    observers.onMemoryFlushModelProgress();
    vi.advanceTimersByTime(14_999);
    expect(guard.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(guard.signal.aborted).toBe(true);
    expect(guard.stall?.message).toContain("after 60s total");
    guard.stop();
  },
);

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
