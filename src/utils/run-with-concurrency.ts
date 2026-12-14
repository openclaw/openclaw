import { AsyncLocalStorage } from "node:async_hooks";
import pMap from "p-map";

type ConcurrencyErrorMode = "continue" | "stop";

export type RunTasksWithConcurrencyResult<T> = {
  results: T[];
  firstError: unknown;
  hasError: boolean;
};

export async function runTasksWithConcurrency<T>(params: {
  tasks: Array<() => Promise<T>>;
  limit: number;
  errorMode?: ConcurrencyErrorMode;
  throwOnError?: boolean;
  onTaskError?: (error: unknown, index: number) => void;
}): Promise<RunTasksWithConcurrencyResult<T>> {
  const { tasks, limit, onTaskError, throwOnError = false } = params;
  const errorMode = params.errorMode ?? "continue";
  if (tasks.length === 0) {
    return { results: [], firstError: undefined, hasError: false };
  }

  const resolvedLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.floor(limit), tasks.length))
    : tasks.length;
  const results: T[] = Array.from({ length: tasks.length });
  let firstError: unknown = undefined;
  let hasError = false;
  return new Promise((resolve, reject) => {
    const runOne = async (task: () => Promise<T>, index: number) => {
      if (errorMode === "stop" && hasError) {
        return;
      }
      try {
        results[index] = await task();
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
        let rejectionError = error;
        try {
          onTaskError?.(error, index);
        } catch (callbackError) {
          rejectionError = callbackError;
        }
        if (throwOnError) {
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the public runner's original task or error-hook rejection value.
          reject(rejectionError);
        }
      }
    };
    const mapper = AsyncLocalStorage.bind((task: () => Promise<T>, index: number) =>
      Promise.resolve().then(() => runOne(task, index)),
    );
    void pMap(tasks.slice(), mapper, { concurrency: resolvedLimit }).then(
      () => resolve({ results, firstError, hasError }),
      reject,
    );
  });
}
