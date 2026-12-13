import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { getGatewayShutdownCleanupSignal } from "../../process/gateway-work-admission.js";

export const SESSION_READ_CAPACITY_WAIT_MS = 2_000;

export async function runSessionReadWithCapacityWait<T>(
  run: () => Promise<T>,
  waitMs = SESSION_READ_CAPACITY_WAIT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = performance.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof WorkerTaskError) ||
        error.code !== "overloaded" ||
        !error.capacityAvailable ||
        getGatewayShutdownCleanupSignal().aborted
      ) {
        throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw error;
      }
      await waitForCapacityOrDeadline(error.capacityAvailable, remaining, signal);
      if (deadline - performance.now() <= 0) {
        throw error;
      }
    }
  }
}

function waitForCapacityOrDeadline(
  available: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
  const abort = () => {
    finish();
    const reason = signal?.reason;
    reject(
      reason instanceof Error ? reason : new WorkerTaskError("session read aborted", "unavailable"),
    );
  };
  const timer = setTimeout(() => {
    finish();
    resolve();
  }, timeoutMs);
  timer.unref?.();
  if (signal?.aborted) {
    abort();
    return promise;
  }
  signal?.addEventListener("abort", abort, { once: true });
  void available.then(
    () => {
      finish();
      resolve();
    },
    (error: unknown) => {
      finish();
      reject(error);
    },
  );
  return promise;
}
