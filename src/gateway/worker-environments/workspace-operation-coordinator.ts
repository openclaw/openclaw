import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { raceNodeWorkerOperation } from "./node-worker-abort.js";

export type WorkerWorkspaceOperationCoordinator = {
  run<T>(environmentId: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
};

export function createWorkerWorkspaceOperationCoordinator(): WorkerWorkspaceOperationCoordinator {
  const queue = new KeyedAsyncQueue();
  return {
    async run<T>(
      environmentId: string,
      operation: () => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      let entered = false;
      const result = queue.enqueue(environmentId, () => {
        signal?.throwIfAborted();
        entered = true;
        return operation();
      });
      try {
        return await raceNodeWorkerOperation(result, signal);
      } catch (error) {
        if (entered) {
          return await result;
        }
        throw error;
      }
    },
  };
}
