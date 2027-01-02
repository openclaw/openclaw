import { expect, vi } from "vitest";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { createDeferredCore } from "../shared/deferred.js";

export function fillSessionStoreQueue(lane = sessionStoreLane) {
  const release = createDeferredCore();
  const blocked = createDeferredCore();
  const pool = lane.pool;
  const released = new Error("Synthetic capacity holder released");
  expect(pool.getSnapshot().pendingTasks).toBe(0);
  const holders = Promise.allSettled(
    Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, () =>
      pool.run(
        async () => {
          await release.promise;
          throw released;
        },
        { inputBytes: 1, timeoutMs: 120_000 },
      ),
    ),
  );
  const refusals: WorkerTaskError[] = [];
  const realRun = pool.run.bind(pool);
  const observer = vi.spyOn(pool, "run").mockImplementation((input, options) =>
    realRun(input, options).catch((error: unknown) => {
      if (error instanceof WorkerTaskError && error.code === "overloaded") {
        refusals.push(error);
        blocked.resolve();
      }
      throw error;
    }),
  );
  return {
    pool,
    blocked: blocked.promise,
    refusals,
    release: () => release.resolve(),
    async [Symbol.asyncDispose]() {
      release.resolve();
      observer.mockRestore();
      const results = await holders;
      expect(
        results.every((result) => result.status === "rejected" && result.reason === released),
      ).toBe(true);
    },
  };
}
