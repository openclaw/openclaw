import { onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import * as mod from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const flushAsync = () => vi.dynamicImportSettled();
const findRun = (requester: string, runId: string) =>
  mod.listSubagentRunsForRequester(requester).find((run) => run.runId === runId);

export function createParentWakeWaits(getWakeCount: () => number) {
  let wakeObserved = createDeferred();
  const settleRootWork = observeRootWork();
  let pendingRootWork = Promise.resolve();
  return {
    notifyWake() {
      wakeObserved.resolve();
      wakeObserved = createDeferred();
    },
    async waitForWakeCount(expectedCount: number) {
      await vi.advanceTimersByTimeAsync(0);
      const entered = async () => {
        while (getWakeCount() < expectedCount) {
          await wakeObserved.promise;
        }
      };
      pendingRootWork = pendingRootWork.then(() => settleRootWork(true));
      await Promise.race([entered(), pendingRootWork]);
      if (getWakeCount() >= expectedCount) {
        return;
      }
      throw new Error(`expected ${expectedCount} parent wake(s), got ${getWakeCount()}`);
    },
    async flushOwnedWork() {
      await flushAsync();
      await settleRootWork(true);
    },
    async settle() {
      try {
        await pendingRootWork;
      } finally {
        try {
          await settleRootWork();
        } finally {
          await flushAsync();
        }
      }
    },
  };
}

export function createLifecycleWaits(requesterSessionKey: string) {
  const waitForRun = async (runId: string, matches: (run: SubagentRunRecord) => boolean) => {
    const reached = createDeferred<SubagentRunRecord>();
    const observe = () => {
      const run = findRun(requesterSessionKey, runId);
      if (run && matches(run)) {
        reached.resolve(run);
      }
    };
    const stop = subscribeSubagentRunChanges("projection", observe);
    onTestFinished(stop);
    try {
      observe();
      await vi.advanceTimersByTimeAsync(0);
      return await reached.promise;
    } finally {
      stop();
    }
  };

  const waitForDeliveredCleanup = async (runId: string) => {
    await waitForRun(
      runId,
      (run) =>
        run.delivery?.status === "delivered" && typeof run.cleanupCompletedAt === "number",
    );
  };

  return { flushAsync, waitForRun, waitForDeliveredCleanup };
}
