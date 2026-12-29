import { afterEach, expect, it, vi } from "vitest";
import { waitForTranscriptTurn } from "../../scripts/perf/transcript-turn-wait.ts";

const runId = "turn-2";
const queued = { runId, status: "pending", timeoutPhase: "queue", providerStarted: false };

afterEach(() => {
  vi.useRealTimers();
});

it("waits for the queued turn without sending it again or extending either timeout", async () => {
  vi.useFakeTimers();
  const done = { runId, status: "ok" };
  const rpc = vi.fn().mockResolvedValueOnce(queued).mockResolvedValueOnce(done);
  const result = waitForTranscriptTurn(rpc, runId);
  await vi.advanceTimersByTimeAsync(25);
  await expect(result).resolves.toEqual({ settled: done, pendingWaits: 1 });
  expect(rpc.mock.calls).toEqual([
    ["agent.wait", { runId, timeoutMs: 100_000 }, 120_000],
    ["agent.wait", { runId, timeoutMs: 99_975 }, 119_975],
  ]);
});

it("ends a pending wait when the original request used the budget", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async () => {
    vi.advanceTimersByTime(100_000);
    return queued;
  });
  await expect(waitForTranscriptTurn(rpc, runId)).rejects.toThrow("still queued");
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("passes terminal errors through and refuses a different turn", async () => {
  const cancelled = { runId, status: "error", stopReason: "rpc" };
  const rpc = vi
    .fn()
    .mockResolvedValueOnce(cancelled)
    .mockResolvedValueOnce({ ...queued, runId: "turn-1" });
  await expect(waitForTranscriptTurn(rpc, runId)).resolves.toEqual({
    settled: cancelled,
    pendingWaits: 0,
  });
  await expect(waitForTranscriptTurn(rpc, runId)).rejects.toThrow("this turn");
  expect(rpc).toHaveBeenCalledTimes(2);
});
