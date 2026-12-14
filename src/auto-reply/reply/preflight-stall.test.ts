import { afterEach, expect, it, vi } from "vitest";
import { createSessionControllerWatchdog } from "../../sessions/session-controller.watchdog.js";
import { startMemoryFlushStallGuard } from "./preflight-stall.js";

afterEach(() => {
  vi.useRealTimers();
});

it("aborts a silent flush after the compaction window, measured from its last output", () => {
  vi.useFakeTimers();
  const progress = vi.fn();
  const replyOperation = {
    watchdog: { progress, beginWait: vi.fn(() => ({ close: vi.fn(), updateDeadline: vi.fn() })) },
  };
  const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 5 } } } };
  expect(startMemoryFlushStallGuard({ cfg }, {}, undefined)).toBeUndefined();
  const guard = startMemoryFlushStallGuard(
    { cfg, replyOperation },
    { provider: "openai", model: "gpt-main" },
    undefined,
  )!;
  guard.setModel("ollama", "qwen-local");
  vi.advanceTimersByTime(4_000);
  guard.progress(new AbortController().signal);
  expect(progress).toHaveBeenCalledWith("semantic", "memory_flush:model_output");
  vi.advanceTimersByTime(4_999);
  expect(guard.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(guard.signal.aborted).toBe(true);
  expect(guard.signal.reason).toBe(guard.stall);
  expect(guard.stall?.message).toBe(
    "memory flush timed out on ollama/qwen-local after 5s without output",
  );
  guard.stop();
});

it.each(["stalls", "completes"] as const)(
  "bounds the parent watchdog wait when memory maintenance %s",
  (exit) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: 0,
      isCurrent: () => true,
      readPhase: () => "active",
      requestStop: () => "blocked",
      expireCleanup: () => "blocked",
    });
    const cfg = { agents: { defaults: { compaction: { timeoutSeconds: 600 } } } };
    const guard = startMemoryFlushStallGuard({ cfg, replyOperation: { watchdog } }, {}, undefined)!;
    try {
      expect(watchdog.snapshot().waits).toEqual([
        expect.objectContaining({ kind: "deferred_maintenance", deadlineAtMs: 630_000 }),
      ]);
      vi.advanceTimersByTime(10_000);
      guard.progress(guard.signal);
      expect(watchdog.snapshot().waits).toEqual([
        expect.objectContaining({ deadlineAtMs: 640_000 }),
      ]);
      vi.advanceTimersByTime(361_000);
      expect(watchdog.decide().action).not.toBe("stop");
      if (exit === "stalls") {
        vi.advanceTimersByTime(239_000);
        expect(guard.signal.aborted).toBe(true);
        guard.stop();
        expect(watchdog.decide().action).toBe("observe");
        vi.advanceTimersByTime(30_001);
        expect(watchdog.decide()).toMatchObject({ action: "stop", reason: "semantic_stall" });
      } else {
        guard.stop();
        expect(watchdog.snapshot().waits).toEqual([]);
        expect(watchdog.snapshot().lastProgressReason).toBe("memory_flush:exited");
        expect(watchdog.decide().action).not.toBe("stop");
      }
    } finally {
      guard.stop();
      watchdog.close();
    }
  },
);
