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
});
