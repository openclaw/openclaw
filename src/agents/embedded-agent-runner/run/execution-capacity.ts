import { AsyncLocalStorage } from "node:async_hooks";
import { getBackgroundOwnerLane } from "../../../process/background-work.js";
import { captureMainLaneTransfer } from "../../../process/command-queue.js";
import type { CommandQueueEnqueueFn } from "../../../process/command-queue.types.js";
import { AsyncContext } from "../../../shared/async-context.js";
import { createDeferredCore } from "../../../shared/deferred.js";

type CapacityWait = {
  run: () => Promise<void>;
  resume: () => void;
  reject: (error: unknown) => void;
};

type CapacityOwner = {
  active: boolean;
  transfer?: ReturnType<typeof captureMainLaneTransfer>;
  outside?: <T>(operation: () => Promise<T>) => Promise<T>;
};

const capacityOwner = new AsyncContext<CapacityOwner>(Symbol("executionCapacityOwner"));

export function backgroundChatLane() {
  return getBackgroundOwnerLane("chat", { concurrent: true });
}

export function prepareBackgroundCapacityMove() {
  const owner = capacityOwner.getStore();
  const transfer = (detach?: () => boolean) =>
    owner?.active === true && owner.transfer?.(backgroundChatLane(), detach) === true;
  return { available: () => transfer(), move: (detach: () => boolean) => transfer(detach) };
}

export async function withReleasableExecutionCapacity<T>(
  enqueue: CommandQueueEnqueueFn,
  task: () => Promise<T>,
): Promise<T> {
  let suspended = createDeferredCore<CapacityWait>();
  let pending: CapacityWait | undefined;
  let running: Promise<T> | undefined;
  const owner: CapacityOwner = {
    active: false,
    outside: async <R>(operation: () => Promise<R>) => {
      if (!owner.active) {
        throw new Error("Execution capacity is not held");
      }
      owner.active = false;
      const continuation = createDeferredCore<R>();
      const context = AsyncLocalStorage.snapshot();
      let resume: () => void;
      suspended.resolve({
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
      const result = await enqueue(async () => {
        suspended = createDeferredCore<CapacityWait>();
        owner.active = true;
        owner.transfer = captureMainLaneTransfer();
        running ??= capacityOwner.run(owner, async () => task());
        pending?.resume();
        return await Promise.race([
          running.then((value) => ({ kind: "complete" as const, value })),
          suspended.promise.then((wait) => ({ kind: "suspended" as const, wait })),
        ]);
      });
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
    owner.transfer = undefined;
    owner.outside = undefined;
  }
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
