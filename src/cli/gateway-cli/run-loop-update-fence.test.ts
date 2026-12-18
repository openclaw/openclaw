import { performance } from "node:perf_hooks";
import { expect, it, vi, type MockInstance } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import { runLoopFixture as mocks } from "./run-loop-mocks.test-support.js";
import * as testLoop from "./run-loop.test-support.js";

type LoopParams = Parameters<typeof testLoop.runGatewayLoop>[0];

function waitForCalls(mock: MockInstance, count: number) {
  return testLoop.waitForLoopCondition(
    () => mock.mock.calls.length === count,
    `expected ${count} calls to ${mock.getMockName()}`,
  );
}

function waitForLoopTurn() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

it("records update admission closure in wall-clock time before intent settlement", async () => {
  const admissionClosedAtMs = Math.round(performance.timeOrigin + performance.now()) + 10_000;
  const now = vi.spyOn(Date, "now").mockReturnValue(admissionClosedAtMs);
  mocks.consumeGatewayRestartIntentPayload.mockImplementationOnce(async () => {
    now.mockReturnValue(admissionClosedAtMs + 2_000);
    return { force: true, reason: "update.run", updateRunId: "clock-test-run" };
  });
  try {
    await mocks.withRunningGateway(async ({ captureSignal, start, exited }) => {
      captureSignal("SIGUSR2")();
      await waitForCalls(start, 2);
      captureSignal("SIGINT")();
      await expect(exited).resolves.toBe(0);
      expect(mocks.recordUpdateRestartFence).toHaveBeenCalledExactlyOnceWith(
        "clock-test-run",
        admissionClosedAtMs,
      );
    });
  } finally {
    now.mockRestore();
  }
});

it("records deferred update admission closure after the restarted runtime resets", async () => {
  const firstCronDrain = createDeferredCore<{ drained: boolean; active: number }>();
  mocks.waitForActiveCronTaskRuns.mockReturnValueOnce(firstCronDrain.promise);

  await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
    const start = vi.fn<LoopParams["start"]>(async () =>
      testLoop.createGatewayServer(testLoop.createCloseMock()),
    );
    const { runtime, exited } = testLoop.createRuntimeWithExitSignal();
    const loop = testLoop.runGatewayLoop({ start, runtime, completeBoot: vi.fn() });
    await waitForCalls(start, 1);
    const stop = captureSignal("SIGINT");
    const restart = captureSignal("SIGUSR2");
    try {
      await waitForLoopTurn();
      restart();
      await waitForCalls(mocks.waitForActiveCronTaskRuns, 1);

      mocks.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
        force: true,
        reason: "update.run",
        updateRunId: "startup-update-run",
      });
      restart();
      expect(mocks.recordUpdateRestartFence).not.toHaveBeenCalled();

      const beforeDrain = Date.now();
      firstCronDrain.resolve({ drained: true, active: 0 });
      await waitForCalls(start, 3);
      expect(mocks.recordUpdateRestartFence).toHaveBeenCalledExactlyOnceWith(
        "startup-update-run",
        expect.any(Number),
      );
      expect(mocks.recordUpdateRestartFence.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(beforeDrain);
    } finally {
      firstCronDrain.resolve({ drained: true, active: 0 });
      stop();
      await expect(exited).resolves.toBe(0);
      await loop;
    }
  });
});
