import { beforeAll, describe, expect, it, vi } from "vitest";
import { runSessionReadWithCapacityWait } from "./worker-task-capacity-wait.js";
import { WorkerTaskError } from "./worker-task-pool.js";

describe("runSessionReadWithCapacityWait", () => {
  let ForeignWorkerTaskError: typeof WorkerTaskError;

  beforeAll(async () => {
    // Module re-evaluation mirrors separate module graphs sharing one worker
    // pool singleton (for example, a non-isolated test worker or duplicate
    // bundle copies), where the thrown error class differs from the caller's.
    vi.resetModules();
    ({ WorkerTaskError: ForeignWorkerTaskError } = await import("./worker-task-pool.js"));
    expect(ForeignWorkerTaskError).not.toBe(WorkerTaskError);
  });

  it("waits through an overloaded refusal thrown by another module instance and retries", async () => {
    const capacity = Promise.withResolvers<void>();
    const refusal = new ForeignWorkerTaskError(
      "worker task capacity reached [shared compute]",
      "overloaded",
      { capacityAvailable: capacity.promise, recheckCapacity: () => undefined },
    );
    const run = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce("prepared");

    const pending = runSessionReadWithCapacityWait(run, 2_000);
    capacity.resolve();

    await expect(pending).resolves.toBe("prepared");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not wait on foreign non-overloaded worker task errors", async () => {
    const capacity = Promise.withResolvers<void>();
    const failure = new ForeignWorkerTaskError("worker task failed", "failed", {
      capacityAvailable: capacity.promise,
    });
    const run = vi.fn().mockRejectedValueOnce(failure);

    await expect(runSessionReadWithCapacityWait(run, 2_000)).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(1);
    capacity.resolve();
  });

  it.each([
    ["zero", 0],
    ["negative", -250],
  ])(
    "still submits the first attempt when the capacity wait budget is %s",
    async (_label, waitMs) => {
      const run = vi.fn().mockResolvedValue("prepared");

      await expect(runSessionReadWithCapacityWait(run, waitMs)).resolves.toBe("prepared");
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it("propagates a recoverable refusal without waiting when the budget is spent", async () => {
    const capacity = Promise.withResolvers<void>();
    const refusal = new WorkerTaskError(
      "worker task capacity reached [shared compute]",
      "overloaded",
      { capacityAvailable: capacity.promise },
    );
    const run = vi.fn().mockRejectedValueOnce(refusal);

    await expect(runSessionReadWithCapacityWait(run, 0)).rejects.toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
    capacity.resolve();
  });

  it("shares one capacity notification reaction and detaches settled waiters", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const capacity = Promise.withResolvers<void>();
    const thenSpy = vi.spyOn(capacity.promise, "then");
    const attachments = () => thenSpy.mock.calls.length;
    const refusal = new WorkerTaskError(
      "worker task capacity reached [shared compute]",
      "overloaded",
      { capacityAvailable: capacity.promise },
    );
    const firstController = new AbortController();
    const cancelController = new AbortController();
    const firstRemove = vi.spyOn(firstController.signal, "removeEventListener");
    const cancelRemove = vi.spyOn(cancelController.signal, "removeEventListener");
    const abortReason = new Error("waiter aborted");
    let firstRuns = 0;
    let secondRuns = 0;
    let cancelledRuns = 0;

    try {
      const first = runSessionReadWithCapacityWait(
        () => {
          firstRuns += 1;
          return Promise.reject(refusal);
        },
        20,
        firstController.signal,
      );
      const second = runSessionReadWithCapacityWait(() => {
        secondRuns += 1;
        return secondRuns === 1 ? Promise.reject(refusal) : Promise.resolve("second-ok");
      }, 500);
      const cancelled = runSessionReadWithCapacityWait(
        () => {
          cancelledRuns += 1;
          return Promise.reject(refusal);
        },
        500,
        cancelController.signal,
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(attachments()).toBe(1);

      const firstRejection = expect(first).rejects.toBe(refusal);
      await vi.advanceTimersByTimeAsync(25);
      await firstRejection;
      expect(firstRuns).toBe(1);
      expect(firstRemove).toHaveBeenCalledTimes(1);

      const cancelledRejection = expect(cancelled).rejects.toBe(abortReason);
      cancelController.abort(abortReason);
      await cancelledRejection;
      expect(cancelledRuns).toBe(1);
      expect(cancelRemove).toHaveBeenCalledTimes(1);
      expect(attachments()).toBe(1);

      capacity.resolve();
      await expect(second).resolves.toBe("second-ok");
      expect(secondRuns).toBe(2);
      expect(attachments()).toBe(1);
      // Notification settlement must not run the expired or cancelled
      // waiters' cleanup a second time.
      expect(firstRemove).toHaveBeenCalledTimes(1);
      expect(cancelRemove).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      thenSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("submits normally when the capacity wait budget is positive", async () => {
    const run = vi.fn().mockResolvedValue("prepared");

    await expect(runSessionReadWithCapacityWait(run, 1)).resolves.toBe("prepared");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
