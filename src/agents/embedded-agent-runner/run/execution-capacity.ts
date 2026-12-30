import { AsyncLocalStorage } from "node:async_hooks";
import type { CommandQueueEnqueueFn } from "../../../process/command-queue.types.js";
import { AsyncContext } from "../../../shared/async-context.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";

type CapacityWait = {
  abortSignal?: AbortSignal;
  run: () => Promise<void>;
  resume: () => void;
  reject: (error: unknown) => void;
};

type CapacityOwner = {
  active: boolean;
  instance?: OperationalRunInstanceRef;
  outside?: <T>(operation: () => Promise<T>, abortSignal?: AbortSignal) => Promise<T>;
};

const capacityOwner = new AsyncContext<CapacityOwner>(Symbol("executionCapacityOwner"));

export async function withReleasableExecutionCapacity<T>(
  enqueue: CommandQueueEnqueueFn,
  task: () => Promise<T>,
  instance?: OperationalRunInstanceRef,
): Promise<T> {
  let suspended = createDeferredCore<CapacityWait>();
  let pending: CapacityWait | undefined;
  let running: Promise<T> | undefined;
  const owner: CapacityOwner = {
    active: false,
    instance,
    outside: async <R>(operation: () => Promise<R>, abortSignal?: AbortSignal) => {
      if (!owner.active) {
        throw new Error("Execution capacity is not held");
      }
      owner.active = false;
      const continuation = createDeferredCore<R>();
      const context = AsyncLocalStorage.snapshot();
      let resume: () => void;
      suspended.resolve({
        abortSignal,
        run: async () => {
          try {
            const value = await context(operation);
            resume = () => continuation.resolve(value);
          } catch (error) {
            resume = () => continuation.reject(error);
          }
        },
        resume: () => resume(),
        reject: continuation.reject,
      });
      return continuation.promise;
    },
  };
  try {
    for (;;) {
      const runTicket = async () => {
        suspended = createDeferredCore<CapacityWait>();
        owner.active = true;
        running ??= capacityOwner.run(owner, async () => task());
        pending?.resume();
        return await Promise.race([
          running.then((value) => ({ kind: "complete" as const, value })),
          suspended.promise.then((wait) => ({ kind: "suspended" as const, wait })),
        ]);
      };
      const result = await enqueue(
        runTicket,
        pending?.abortSignal ? { abortSignal: pending.abortSignal } : undefined,
      );
      if (result.kind === "complete") {
        return result.value;
      }
      pending = result.wait;
      await pending.run();
    }
  } catch (error) {
    owner.active = false;
    pending?.reject(error);
    await running?.catch(() => {});
    throw error;
  } finally {
    owner.active = false;
    owner.instance = undefined;
    owner.outside = undefined;
  }
}

export function suspendQueuedExecutionCapacity(
  instance: OperationalRunInstanceRef,
  abortSignal?: AbortSignal,
) {
  const owner = capacityOwner.getStore();
  if (!owner?.active || owner.instance !== instance || !owner.outside) {
    return undefined;
  }
  const admitted = createDeferredCore();
  const resumed = owner.outside(() => admitted.promise, abortSignal);
  return () => {
    admitted.resolve();
    return resumed;
  };
}

export function outsideExecutionCapacity<T>(operation: () => Promise<T>): Promise<T> {
  const owner = capacityOwner.getStore();
  if (!owner) {
    return operation();
  }
  return owner.outside
    ? owner.outside(operation)
    : Promise.reject(new Error("Execution capacity is not held"));
}
