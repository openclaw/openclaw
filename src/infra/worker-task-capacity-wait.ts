import { getGatewayShutdownCleanupSignal } from "../process/gateway-work-admission.js";
import { WorkerTaskError } from "./worker-task-pool.js";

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
      let blocked = { message: error.message, capacityAvailable: error.capacityAvailable };
      for (;;) {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          await waitForCapacityOrDeadline(blocked.capacityAvailable, remaining, signal);
        }
        if (deadline - performance.now() <= 0) {
          if (blocked.capacityAvailable === error.capacityAvailable) {
            throw error;
          }
          throw new WorkerTaskError(blocked.message, error.code, {
            cause: error,
            capacityAvailable: blocked.capacityAvailable,
            recheckCapacity: error.recheckCapacity,
          });
        }
        const next = error.recheckCapacity?.();
        if (!next || getGatewayShutdownCleanupSignal().aborted) {
          break;
        }
        blocked = next;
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
