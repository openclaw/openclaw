import { AsyncLocalStorage } from "node:async_hooks";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { MatrixTimeoutConfig } from "../../types.js";

const monitorTaskSignal = new AsyncLocalStorage<AbortSignal>();

export function getMatrixMonitorTaskSignal(): AbortSignal | undefined {
  return monitorTaskSignal.getStore();
}

export function createMatrixMonitorTaskRunner(params: {
  cfg?: MatrixTimeoutConfig;
  logger: RuntimeLogger;
  logVerboseMessage: (message: string) => void;
}) {
  const inFlight = new Set<Promise<void>>();
  const shutdownController = new AbortController();
  let closed = false;

  const runTask = (task: () => Promise<void>): Promise<void> => {
    if (closed) {
      return Promise.reject(new Error("Matrix monitor is stopped"));
    }
    const taskPromise = monitorTaskSignal.run(shutdownController.signal, () =>
      Promise.resolve().then(task),
    );
    const observed = taskPromise.catch(() => {}).finally(() => inFlight.delete(observed));
    inFlight.add(observed);
    return taskPromise;
  };

  const runDetachedTask = (label: string, task: () => Promise<void>): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    return runTask(task).catch((error: unknown) => {
      const message = String(error);
      params.logVerboseMessage(`matrix: ${label} failed (${message})`);
      params.logger.warn("matrix background task failed", { task: label, error: message });
    });
  };

  const waitForIdle = async (): Promise<void> => {
    const idleTimeoutMs = resolveTimeoutMs("plugin.matrix.shutdown", 30_000, params.cfg);
    while (inFlight.size > 0) {
      const timedOut = await raceWithTimeout(Promise.race(inFlight), idleTimeoutMs, () => true, {
        ref: false,
      });
      if (timedOut) {
        shutdownController.abort();
        params.logger.warn("matrix waitForIdle timed out", {
          idleTimeoutMs,
          remaining: inFlight.size,
        });
        return;
      }
    }
  };

  return {
    close: () => {
      closed = true;
      shutdownController.abort();
    },
    runTask,
    runDetachedTask,
    waitForIdle,
  };
}
