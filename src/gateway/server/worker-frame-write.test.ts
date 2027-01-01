import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { restoreMocksAndTimers } from "../../test-utils/mock-cleanup.js";
import { createWorkerFrameWriteObserver } from "./worker-frame-write.js";

afterEach(restoreMocksAndTimers);

it.each([false, true])(
  "distinguishes a blocked loop from an asynchronous write wait (blocked: %s)",
  (blocked) => {
    vi.useFakeTimers();
    const origin = Date.now();
    vi.spyOn(performance, "now").mockImplementation(() => Date.now() - origin);
    const log = { debug: vi.fn(), isEnabled: () => true };
    const socket = { bufferedAmount: 123, bytesWritten: 200 };
    const observe = createWorkerFrameWriteObserver(socket, log, "Worker launch phase", {
      launchId: "synthetic",
    })!;
    const written = observe(432_002);
    expect(log.debug).not.toHaveBeenCalled();
    if (blocked) {
      vi.setSystemTime(origin + 500);
    } else {
      vi.advanceTimersByTime(500);
    }
    socket.bytesWritten += 154_010;
    written();
    expect(log.debug).toHaveBeenCalledExactlyOnceWith("Worker launch phase", {
      launchId: "synthetic",
      phase: "frame-written",
      atMs: origin + 500,
      elapsedMs: 500,
      frameBytes: 432_002,
      socketBytesWritten: 154_010,
      bufferedAmountAtSend: 123,
      eventLoopDelayMs: blocked ? 490 : 0,
      eventLoopSampledMs: 500,
      outcome: "written",
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("does no sampling with debug disabled and bounds an unsettled debug write", () => {
  vi.useFakeTimers();
  const origin = Date.now();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() - origin);
  const log = { debug: vi.fn(), isEnabled: () => false };
  const socket = { bufferedAmount: 0 };
  expect(createWorkerFrameWriteObserver(socket, log, "Worker hello phase", {})).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  const observe = createWorkerFrameWriteObserver(
    socket,
    { ...log, isEnabled: () => true },
    "Worker hello phase",
    {},
  )!;
  const written = observe(323_000);
  vi.advanceTimersByTime(10_000);
  expect(vi.getTimerCount()).toBe(0);
  expect(log.debug).not.toHaveBeenCalled();
  vi.advanceTimersByTime(5_000);
  written(new Error("synthetic failure"));
  expect(log.debug).toHaveBeenCalledWith(
    "Worker hello phase",
    expect.objectContaining({
      outcome: "error",
      socketBytesWritten: undefined,
      elapsedMs: 15_000,
      eventLoopDelayMs: 0,
      eventLoopSampledMs: 10_000,
    }),
  );
  expect(JSON.stringify(log.debug.mock.calls)).not.toContain("synthetic failure");
});
