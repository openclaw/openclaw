import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForEventLoopReady } from "./event-loop-ready.js";
import { MAX_SAFE_TIMEOUT_DELAY_MS } from "./timeouts.js";

describe("waitForEventLoopReady", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("falls back when maxWaitMs is non-finite instead of arming a NaN timer", async () => {
    vi.useFakeTimers();
    const readiness = waitForEventLoopReady({
      maxWaitMs: Number.NaN,
      intervalMs: 25,
      consecutiveReadyChecks: 2,
    });

    await vi.advanceTimersByTimeAsync(50);
    await expect(readiness).resolves.toEqual({
      ready: true,
      aborted: false,
      elapsedMs: 50,
      checks: 2,
      maxDriftMs: 0,
    });
  });

  it("waits through the safe timer ceiling for oversized readiness intervals", async () => {
    vi.useFakeTimers();
    const completed = vi.fn();
    const readiness = waitForEventLoopReady({
      maxWaitMs: Number.MAX_SAFE_INTEGER,
      intervalMs: Number.MAX_SAFE_INTEGER,
      consecutiveReadyChecks: 1,
    });
    void readiness.then(completed);

    await vi.advanceTimersByTimeAsync(MAX_SAFE_TIMEOUT_DELAY_MS - 1);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(readiness).resolves.toMatchObject({
      ready: true,
      checks: 1,
    });
  });

  it.each([
    [4, undefined, 4],
    [20_000, undefined, 20_000],
    [4, 5, 5],
    [-1, undefined, 10_000],
  ] as const)(
    "uses readiness budget %s with override %s",
    async (configured, explicit, expected) => {
      vi.useFakeTimers();

      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "gateway-client.event-loop-ready": configured }),
      );
      const readiness = waitForEventLoopReady({
        maxWaitMs: explicit,
        intervalMs: 30_000,
        consecutiveReadyChecks: 2,
      });

      await vi.advanceTimersByTimeAsync(30_000);

      await expect(readiness).resolves.toEqual({
        ready: false,
        aborted: false,
        elapsedMs: expected,
        checks: 1,
        maxDriftMs: 0,
      });
    },
  );

  it("clears pending readiness timers when aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    const readiness = waitForEventLoopReady({
      maxWaitMs: 100,
      intervalMs: 10,
      signal: controller.signal,
    });

    controller.abort();

    await expect(readiness).resolves.toEqual({
      ready: false,
      aborted: true,
      elapsedMs: 0,
      maxDriftMs: 0,
      checks: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
