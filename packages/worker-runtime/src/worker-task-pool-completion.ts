import { channel as createDiagnosticsChannel } from "node:diagnostics_channel";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { WorkerComputePermit } from "./worker-task-capacity.js";
import { workerTaskRetirementError, workerTaskUnavailableError } from "./worker-task-error.js";
import type { WorkerPoolMemoryBudget } from "./worker-task-host.js";
import { finishWorkerTaskWaits } from "./worker-task-pool-memory.js";
import { joinOwnedWorkerTasks } from "./worker-task-pool-owned.js";
import type { Task, WorkerTaskPoolDispatch } from "./worker-task-pool.types.js";

const taskDiagnostics = createDiagnosticsChannel("openclaw.worker.task");

export type WorkerTaskCompletion<Input, Output> = {
  preparationCleanups: Map<Task<Input, Output>, Promise<void>>;
  releaseAdmission(task: Task<Input, Output>): void;
  releaseCompute(permit: WorkerComputePermit): void;
  diagnostics(): ReturnType<WorkerTaskPoolDispatch["getSnapshot"]> & {
    worker: string | undefined;
    pendingBytes: number;
  };
};

export function joinWorkerTaskPreparationCleanups<Input, Output>(
  completion: WorkerTaskCompletion<Input, Output>,
  artifactCleanup: Promise<unknown>,
): Promise<void> {
  return joinOwnedWorkerTasks([
    ...[...completion.preparationCleanups].map(([task, cleanup]) =>
      cleanup.finally(() => {
        if (completion.preparationCleanups.delete(task)) {
          completion.releaseAdmission(task);
        }
      }),
    ),
    artifactCleanup.then(() => undefined),
  ]);
}

function notifyExecutionSettled<Input, Output>(task: Task<Input, Output>): Error | undefined {
  try {
    if (!task.executionNotified) {
      task.executionNotified = true;
      task.options.onExecutionSettled?.({ retired: task.slot?.retired === true });
    }
  } catch (error) {
    return toErrorObject(error, "worker settlement receipt failed");
  }
  return undefined;
}

export function createWorkerTaskCompletion<Input, Output>(
  task: Task<Input, Output>,
  completion: WorkerTaskCompletion<Input, Output>,
  error: Error | undefined,
  value: Output | undefined,
  context: { budget: WorkerPoolMemoryBudget | undefined; retire: boolean | "resource" },
): {
  slot: Task<Input, Output>["slot"];
  complete: () => void;
  resolveFailure?: () => Error;
} {
  finishWorkerTaskWaits(task, context.budget);
  task.done = true;
  task.observation?.completed();
  task.observation = undefined;
  task.runInContext(() => task.controller?.abort(error));
  clearTimeout(task.timer);
  task.deadline = undefined;
  task.options.signal?.removeEventListener("abort", task.abort);
  const slot = task.slot;
  const native = slot?.native;
  const channelFailure = native?.taskChannelFailure;
  // Task-port and cleanup-receipt loss can precede the supervisor's error/exit.
  // Retire normally, but choose the caller's failure only after the native join.
  const resolveFailure =
    slot &&
    native &&
    error &&
    (context.retire === "resource" ||
      (channelFailure && (error === channelFailure || error.cause === channelFailure)))
      ? () => {
          const failure = native.terminalFailure;
          if (failure) {
            return workerTaskUnavailableError(slot, String(failure), failure, task);
          }
          return native.executionStopped
            ? workerTaskUnavailableError(
                slot,
                `${channelFailure?.message ?? error.message}; worker exited with code ${native.executionExitCode}`,
                channelFailure ?? error,
                task,
              )
            : error;
        }
      : undefined;
  if (task.owner && resolveFailure) {
    task.owner.onCloseError = (failure) =>
      task.reject(workerTaskRetirementError(resolveFailure(), failure));
  }
  const preparation = task.owner ? undefined : task.preparation;
  let settlementError: Error | undefined;
  const complete = () => {
    if (!task.owner && !preparation) {
      completion.releaseAdmission(task);
    }
    const failure = resolveFailure?.() ?? error;
    try {
      return completeWorkerTask(task, completion, failure, value, settlementError);
    } finally {
      if (task.owner && resolveFailure) {
        task.reject(failure);
      }
    }
  };
  if (task.owner) {
    task.owner.complete = complete;
    task.owner.retire ||=
      Boolean(context.retire) || Boolean(error && slot && task.preparedAt !== undefined);
  }
  if (!preparation) {
    return { slot, complete, resolveFailure };
  }
  const cleanup = Promise.withResolvers<void>();
  completion.preparationCleanups.set(task, cleanup.promise);
  // A failed callback stays admission-bounded until close observes its outcome.
  void cleanup.promise.catch(() => undefined);
  return {
    slot,
    resolveFailure,
    complete: () => {
      // Report retirement and reject independently of the input factory.
      // Preparation cleanup below still owns input and admission.
      settlementError = task.runInContext(() => notifyExecutionSettled(task));
      if (error) {
        task.reject(resolveFailure?.() ?? error);
      }
      void preparation.promise
        .then(() => {
          const failure = complete();
          if (failure) {
            throw failure;
          }
          completion.preparationCleanups.delete(task);
          completion.releaseAdmission(task);
          cleanup.resolve();
        })
        .catch(cleanup.reject);
    },
  };
}

function completeWorkerTask<Input, Output>(
  task: Task<Input, Output>,
  completion: WorkerTaskCompletion<Input, Output>,
  error?: Error,
  value?: Output,
  settlementError?: Error,
): Error | undefined {
  return task.runInContext(() => {
    let completionError = error ?? settlementError;
    const cleanupErrors: Error[] = settlementError ? [settlementError] : [];
    try {
      // Retiring completion follows native exit. Queued inputs were never delivered.
      if (!task.inputConsumed) {
        task.inputConsumed = true;
        task.options.onInputConsumed?.();
      }
      const release = task.exchange?.onConsumed;
      task.exchange = undefined;
      release?.();
    } catch (releaseError) {
      const cleanupError = toErrorObject(releaseError, "worker input release failed");
      cleanupErrors.push(cleanupError);
      completionError ??= cleanupError;
    }
    const receiptError = notifyExecutionSettled(task);
    if (receiptError) {
      cleanupErrors.push(receiptError);
      completionError ??= receiptError;
    }
    const permit = task.computePermit;
    task.computePermit = undefined;
    if (permit) {
      completion.releaseCompute(permit);
    }
    if (taskDiagnostics.hasSubscribers) {
      const now = performance.now();
      taskDiagnostics.publish({
        ...completion.diagnostics(),
        outcome: completionError ? "failed" : "ok",
        queueMs: (task.startedAt ?? now) - task.enqueuedAt,
        preparationMs: task.startedAt === undefined ? 0 : (task.preparedAt ?? now) - task.startedAt,
        runMs: task.preparedAt === undefined ? 0 : now - task.preparedAt,
        transferMs: task.transferMs,
        hostWaitMs: task.hostWaitMs,
      });
    }
    const firstCleanupError = cleanupErrors[0];
    const cleanupError =
      cleanupErrors.length > 1
        ? new AggregateError(cleanupErrors, "Worker task cleanup failed", {
            cause: firstCleanupError,
          })
        : firstCleanupError;
    if (task.owner) {
      if (cleanupError) {
        throw cleanupError;
      }
    } else if (completionError) {
      task.reject(completionError);
    } else {
      // SAFETY: Only a validated successful worker reply supplies the completion value.
      task.resolve(value as Output);
    }
    return cleanupError;
  });
}
