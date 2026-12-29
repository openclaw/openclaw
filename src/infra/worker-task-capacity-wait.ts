import { getGatewayShutdownCleanupSignal } from "../process/gateway-work-admission.js";
import { isWorkerTaskError, WorkerTaskError } from "./worker-task-pool.js";

export const SESSION_READ_CAPACITY_WAIT_MS = 2_000;
export const SESSION_READ_CAPACITY_WAIT_TURN_FLOOR_MS = 20_000;

export async function runSessionReadWithCapacityWait<T>(
  run: () => Promise<T>,
  waitMs = SESSION_READ_CAPACITY_WAIT_MS,
  signal?: AbortSignal,
  onRecoveryStart?: () => void,
): Promise<T> {
  if (signal?.aborted) {
    signal.throwIfAborted();
  }
  // The first submission is ordinary admission and always runs. `waitMs` only
  // bounds recovery waits after a recoverable capacity refusal.
  const deadline = performance.now() + Math.max(0, waitMs);
  let recoveryStarted = false;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (
        !isWorkerTaskError(error, "overloaded") ||
        !error.capacityAvailable ||
        getGatewayShutdownCleanupSignal().aborted
      ) {
        throw error;
      }
      if (!recoveryStarted) {
        recoveryStarted = true;
        if (waitMs > 0) {
          onRecoveryStart?.();
        }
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

type CapacityWaitWaiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
};

const capacityNotifications = new WeakMap<Promise<void>, Set<CapacityWaitWaiter>>();

function subscribeToCapacityNotification(
  available: Promise<void>,
  waiter: CapacityWaitWaiter,
): () => void {
  const existing = capacityNotifications.get(available);
  const waiters = existing ?? new Set<CapacityWaitWaiter>();
  if (!existing) {
    capacityNotifications.set(available, waiters);
    const settle = (failed: boolean, error?: unknown) => {
      capacityNotifications.delete(available);
      const pending = [...waiters];
      waiters.clear();
      for (const entry of pending) {
        if (failed) {
          entry.reject(error);
        } else {
          entry.resolve();
        }
      }
    };
    void available.then(
      () => settle(false),
      (error: unknown) => settle(true, error),
    );
  }
  waiters.add(waiter);
  return () => {
    waiters.delete(waiter);
  };
}

function waitForCapacityOrDeadline(
  available: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let unsubscribe = () => {};
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    unsubscribe();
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
  unsubscribe = subscribeToCapacityNotification(available, {
    resolve: () => {
      finish();
      resolve();
    },
    reject: (error) => {
      finish();
      reject(error);
    },
  });
  return promise;
}
