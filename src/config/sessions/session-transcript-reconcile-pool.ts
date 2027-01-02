import { addAbortListener } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import type { Result } from "@openclaw/normalization-core/result";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { runWithSqliteDatabaseAdmissionTurn } from "../../infra/sqlite-database-admission-turn.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { recordWorkerMessage, observeWorkerMessage } from "../../infra/worker-message-metrics.js";
import { resolveWorkerPoolSize } from "../../infra/worker-pool-sizing.js";
import { WorkerTaskError, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { resolveTimeoutMs } from "../timeout-defaults.js";
import {
  SQLITE_ARCHIVE_TASK_TIMEOUT_MS,
  SQLITE_WORKER_RETIREMENT_GRACE_MS,
  watchSqliteWorkerSettlement,
} from "./session-accessor.sqlite-archive-worker-lifetime.js";
import {
  withSqliteWorkerLifecycleCoordination,
  type SqliteMutationWorkerCoordination,
} from "./session-accessor.sqlite-worker-coordination.js";
import type {
  SessionTranscriptReconcileWorkerInput,
  SessionTranscriptReconcileWorkerMessage,
  SessionTranscriptReconcileWorkerTask,
} from "./session-transcript-reconcile.worker.js";

type ReconcilePool = WorkerTaskPool<SessionTranscriptReconcileWorkerTask, void>;
type ReconcileRuntime = {
  pool?: ReconcilePool;
  operations: Map<Promise<unknown>, AbortController>;
  tasks: Map<AbortController, string>;
  stopped: boolean;
  closing?: Promise<void>;
};
const MAX_WORKERS = resolveWorkerPoolSize("writer");
const log = createSubsystemLogger("sessions/transcript-index");
const runtime = resolveGlobalSingleton<ReconcileRuntime>(
  Symbol.for("openclaw.sessionTranscriptReconcilePool"),
  () => ({
    operations: new Map(),
    tasks: new Map(),
    stopped: false,
  }),
  () => closeSessionTranscriptReconcileWorkerPool(),
);

export type SessionTranscriptReconcileOperation = {
  signal: AbortSignal;
  shouldYield(): boolean;
  startTask(
    input: SessionTranscriptReconcileWorkerInput,
  ): ReturnType<typeof startReconcileWorkerTask>;
};

export function isSessionTranscriptReconcileWorkerPoolClosing(): boolean {
  return runtime.stopped;
}

export function runSessionTranscriptReconcileOperation<T>(
  run: (operation: SessionTranscriptReconcileOperation) => Promise<T>,
  owner?: { agentId: string; path: string },
  signal?: AbortSignal,
): Promise<T> {
  if (runtime.stopped) {
    return Promise.reject(new Error("Session transcript reconciliation lifecycle is closed"));
  }
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort(signal.reason);
  }
  const abort = signal && addAbortListener(signal, () => controller.abort(signal.reason));
  let unregister: (() => void) | undefined;
  const completion = createDeferredCore<T>();
  const promise = completion.promise.finally(() => {
    abort?.[Symbol.dispose]();
    runtime.operations.delete(promise);
    unregister?.();
  });
  runtime.operations.set(promise, controller);
  try {
    unregister =
      owner &&
      registerOpenClawAgentDatabaseAsyncResource({
        ...owner,
        retireBeforeIdleWriter: true,
        revoke: () => controller.abort(new Error("Session transcript reconciliation was revoked")),
        close: () =>
          promise.then(
            () => undefined,
            () => undefined,
          ),
      });
    completion.resolve(
      run({
        signal: controller.signal,
        shouldYield: () => runtime.operations.size > 1,
        startTask: (input) => {
          if (input.mode === "release") {
            return startReconcileWorkerTask(input);
          }
          controller.signal.throwIfAborted();
          return startReconcileWorkerTask(input, controller.signal);
        },
      }),
    );
  } catch (error) {
    completion.reject(error);
  }
  return promise;
}

export class TranscriptLeaseCleanupError extends AggregateError {
  constructor(errors: unknown[], cause: unknown) {
    super(
      errors,
      "Transcript lease cleanup incomplete; restart OpenClaw before deleting this agent",
      { cause },
    );
  }
}

export async function finishSessionTranscriptReconcileTask<T>({
  operation,
  task,
  input,
  handlingMessage,
  terminalReceived,
  outcome,
}: {
  operation: SessionTranscriptReconcileOperation;
  task: Awaited<ReturnType<typeof startReconcileWorkerTask>>;
  input: Exclude<SessionTranscriptReconcileWorkerInput, { mode: "release" }>;
  handlingMessage: Promise<void> | undefined;
  terminalReceived: boolean;
  outcome: Result<T, unknown>;
}): Promise<T> {
  const worker = task.port;
  let plannerFailure: Error | undefined;
  try {
    if (!terminalReceived) {
      task.controller.abort();
    }
    await handlingMessage;
    if (terminalReceived) {
      worker.postMessage({ type: "release" }, []);
      recordWorkerMessage("lifecycle", "to_worker");
    }
    const plannerRelease = await task.leaseRelease;
    let cleanup = plannerRelease;
    if (!cleanup.released && !cleanup.releaseFailed) {
      const releaseTask = await operation.startTask({
        mode: "release",
        leaseId: input.leaseId,
        path: input.path,
        stateDir: input.stateDir,
        externallySupervised: input.externallySupervised,
      });
      try {
        cleanup = await releaseTask.leaseRelease;
      } finally {
        releaseTask.port.close();
        releaseTask.port.removeAllListeners();
      }
    }
    if (cleanup.failure) {
      throw cleanup.failure;
    }
    if (outcome.ok && plannerRelease.failure) {
      plannerFailure = plannerRelease.failure;
    }
  } catch (error) {
    throw new TranscriptLeaseCleanupError(outcome.ok ? [error] : [outcome.error, error], error);
  } finally {
    worker.close();
    worker.removeAllListeners();
  }
  if (!outcome.ok) {
    throw outcome.error;
  }
  if (plannerFailure) {
    throw plannerFailure;
  }
  return outcome.value;
}

export function closeSessionTranscriptReconcileWorkerPool(): Promise<void> {
  if (runtime.closing) {
    return runtime.closing;
  }
  runtime.stopped = true;
  const deadline = setTimeout(() => {
    const error = new Error("Session transcript reconciliation shutdown grace expired");
    log.warn(
      `${error.message}; cancelling ${runtime.operations.size} operations; terminating workers: ${[...runtime.tasks.values()].join(", ") || "none"}`,
    );
    for (const controller of runtime.operations.values()) {
      controller.abort(error);
    }
    for (const controller of runtime.tasks.keys()) {
      controller.abort(error);
    }
  }, SQLITE_WORKER_RETIREMENT_GRACE_MS);
  runtime.closing = Promise.resolve()
    .then(async () => {
      while (runtime.operations.size) {
        await Promise.allSettled(runtime.operations.keys());
      }
      await runtime.pool?.close();
      runtime.pool = undefined;
      runtime.stopped = false;
    })
    .finally(() => {
      clearTimeout(deadline);
      runtime.closing = undefined;
    });
  return runtime.closing;
}

export function getSessionTranscriptReconcileWorkerPoolSnapshot() {
  return (
    runtime.pool?.getSnapshot() ?? {
      maxWorkers: MAX_WORKERS,
      workers: 0,
      workersCreated: 0,
      activeTasks: 0,
      pendingTasks: 0,
    }
  );
}

async function startReconcileWorkerTask(
  input: SessionTranscriptReconcileWorkerInput,
  signal?: AbortSignal,
) {
  const owner = {
    actorId: `transcript:${input.mode}:${input.leaseId}`,
    context: captureOpenClawStateWorkerContext({
      initializationAgentPaths: [input.path],
      env: {
        OPENCLAW_STATE_DIR: input.stateDir,
        ...(input.externallySupervised ? { OPENCLAW_SUPERVISOR_MODE: "external" } : {}),
      },
    }),
  };
  const sourceIdentity =
    input.mode === "disk" ? readDatabasePathIdentitySync(input.path).key : undefined;
  if (input.mode === "disk" && owner.context.admission.identity.key.startsWith("path:")) {
    const { runOpenClawStateWorkerOperation } =
      await import("../../state/openclaw-state-worker-store.js");
    await runOpenClawStateWorkerOperation(owner.context, async () => undefined, {
      signal,
    });
  }
  signal?.throwIfAborted();
  const pool = (runtime.pool ??= new WorkerTaskPool<SessionTranscriptReconcileWorkerTask, void>({
    workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sessionTranscriptReconcile),
    workerOptions: { resourceLimits: { maxOldGenerationSizeMb: 512 } },
    maxWorkers: MAX_WORKERS,
  }));
  const { port1: port, port2 } = new MessageChannel();
  const controller = new AbortController();
  runtime.tasks.set(controller, `transcript:${input.mode}:${input.leaseId} (${input.path})`);
  const closed = new Promise<void>((resolve) => {
    port.once("close", resolve);
  });
  let released = false;
  let releaseFailed = false;
  let failure: Error | undefined;
  let restartStallDeadline: (() => void) | undefined;
  port.on("message", (message: SessionTranscriptReconcileWorkerMessage) => {
    restartStallDeadline?.();
    observeWorkerMessage(
      message,
      "from_worker",
      "sqlite_reply",
      message.type === "fts-chunk" ? message.chunk.textBytes.byteLength : undefined,
    );
    if (message.type === "lease-released") {
      released = true;
    } else if (message.type === "lease-release-failed") {
      releaseFailed = true;
      failure = new Error(message.error);
    }
  });
  const inputBytes =
    128 +
    2 *
      (owner.actorId.length +
        owner.context.admission.databasePath.length +
        owner.context.environment.OPENCLAW_STATE_DIR.length) +
    (input.mode === "release"
      ? 0
      : input.sessionIds.reduce((bytes, id) => bytes + 2 * id.length, 0)) +
    2 * (input.stateDir.length + input.leaseId.length + input.path.length) +
    (input.mode === "disk" ? 2 * input.agentId.length : 0);
  let poolCompletion: Promise<void> | undefined;
  const execute = async (coordination?: SqliteMutationWorkerCoordination) => {
    const waiting = new AbortController();
    const abort = addAbortListener(controller.signal, () =>
      waiting.abort(controller.signal.reason),
    );
    poolCompletion = racePromiseWithAbortSignal(
      () =>
        runWithSqliteDatabaseAdmissionTurn(input.mode === "disk" ? [input.path] : [], () => {
          abort[Symbol.dispose]();
          controller.signal.throwIfAborted();
          const execution = createDeferredCore();
          const stallTimeoutMs = resolveTimeoutMs(
            "sessions.transcript-rebuild-stall",
            SQLITE_ARCHIVE_TASK_TIMEOUT_MS,
          );
          let stallDeadline: NodeJS.Timeout | undefined;
          restartStallDeadline = () => {
            clearTimeout(stallDeadline);
            stallDeadline = setTimeout(() => {
              restartStallDeadline = undefined;
              watchSqliteWorkerSettlement(execution.promise);
              controller.abort(new WorkerTaskError("worker task timed out", "timeout"));
            }, stallTimeoutMs);
          };
          restartStallDeadline();
          return pool.run(
            () => {
              restartStallDeadline?.();
              return {
                input,
                port: port2,
                coordination,
                sourceIdentity,
              };
            },
            {
              inputBytes,
              onExecutionSettled: () => {
                restartStallDeadline = undefined;
                clearTimeout(stallDeadline);
                execution.resolve();
              },
              transferList: (task) => [
                task.port,
                ...(task.coordination?.databaseAdmission
                  ? [task.coordination.databaseAdmission]
                  : []),
              ],
              signal: controller.signal,
            },
          );
        }),
      waiting.signal,
    );
    try {
      await poolCompletion;
    } finally {
      abort[Symbol.dispose]();
      port2.close();
      await closed;
    }
  };
  const completion = withSqliteWorkerLifecycleCoordination(
    owner.context,
    owner.actorId,
    execute,
    async () => {
      controller.abort();
      await poolCompletion?.catch(() => {});
      port2.close();
      await closed;
    },
    "reconciliation",
  ).finally(() => {
    runtime.tasks.delete(controller);
    port2.close();
  });
  const leaseRelease = Promise.allSettled([completion, closed]).then(([result]) => {
    if (result.status === "rejected") {
      failure ??= toStringifiedError(result.reason);
    }
    if (!released) {
      failure ??= new Error("transcript worker task closed before lease release");
    }
    return { released, releaseFailed, failure };
  });
  const noteProgress = () => restartStallDeadline?.();
  return { port, controller, completion, closed, leaseRelease, noteProgress };
}
