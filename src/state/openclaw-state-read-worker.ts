import { AsyncLocalStorage } from "node:async_hooks";
import { stat } from "node:fs/promises";
import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import { getDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { captureDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { createQueuedDiagnosticPhaseEmitter } from "../infra/diagnostic-events.js";
import { getActiveDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { capturePostgresTrace } from "../infra/diagnostic-trace-propagation.js";
import { getPostgresPool } from "../infra/postgres-sync/pool.js";
import { threadsShareHostClock } from "../infra/process-clock.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { acquireSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import { resolveSqliteDatabaseFilePath } from "../infra/sqlite-database-admission.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";
import { assertDatabaseFileIdentity } from "../infra/sqlite-worker-identity.js";
import {
  captureRetainedNativeWorkerSource,
  type RetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { getPluginExecutionFrame } from "../plugins/plugin-instance-invocation.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  CLI_ADMISSION_BUDGET_REQUEST,
  prepareStateReadAdmission,
} from "./artifact-preserving-state-reads.js";
import {
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "./openclaw-state-db-cache.js";
import {
  closeReadResources,
  createStateReadPool,
  stateReadPools,
  type ReadPool,
} from "./openclaw-state-read-pool.js";
import { requestBytes } from "./openclaw-state-read-request.js";
import type {
  OpenClawStateReadAuthority,
  OpenClawStateReadCommand,
  OpenClawStateReadLocation,
  OpenClawStateReadOutcome,
  OpenClawStateReadOptions,
  OpenClawStateReadRequest,
  OpenClawStateReadReply,
} from "./openclaw-state-read.types.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "./openclaw-state-worker-error.js";

function decodeOpenClawStateReadReply(reply: OpenClawStateReadReply): OpenClawStateReadOutcome {
  if (reply.ok) {
    return { value: reply };
  }
  const error = new Error(reply.message);
  retainOpenClawStateWorkerErrorPayload(error, reply.error);
  return {
    error: hydrateOpenClawStateWorkerError(error, { includeOrdinary: true }),
    sourceAdmitted: reply.sourceAdmitted === true,
  };
}

type ReadOperation = { close(): Promise<void> };
type ReadRuntime = {
  nativeSource: RetainedNativeWorkerSource;
  workerUrl: URL;
  operations: Set<ReadOperation>;
  sealed: boolean;
  pool?: ReadPool;
  awaitedPool?: ReadPool;
  closing?: Promise<void>;
  stopping?: Promise<void>;
};

async function closeReadPool(state: ReadRuntime): Promise<void> {
  if (state.closing) {
    return await state.closing;
  }
  const pools = stateReadPools(state);
  if (!pools.length) {
    return;
  }
  const closing = (async () => {
    const results = await Promise.allSettled(
      pools.map(async (pool) => {
        await closeReadResources(pool);
        await pool.close();
      }),
    );
    throwSqliteLifecycleErrors(
      results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      "Shared-state reader pools cleanup failed",
    );
    state.pool = undefined;
    state.awaitedPool = undefined;
  })();
  state.closing = closing;
  try {
    await closing;
  } finally {
    state.closing = undefined;
  }
}

function readRuntimes() {
  return resolveGlobalSingleton(Symbol.for("openclaw.stateReadWorkers"), () => {
    const sources = new Map<RetainedNativeWorkerSource, ReadRuntime>();
    registerOpenClawStateDatabaseAsyncResource({
      phase: "after-resources",
      async close(identity) {
        const results = await Promise.allSettled(
          [...sources.values()].map(async (state) => {
            if (identity) {
              const resources = await Promise.allSettled(
                stateReadPools(state).map((pool) => closeReadResources(pool, identity.key)),
              );
              throwSqliteLifecycleErrors(
                resources.flatMap((result) =>
                  result.status === "rejected" ? [result.reason] : [],
                ),
                "Shared-state reader resources cleanup failed",
              );
            } else {
              await closeReadPool(state);
            }
          }),
        );
        throwSqliteLifecycleErrors(
          results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
          "Shared-state reader source cleanup failed",
        );
      },
    });
    registerOpenClawStateDatabaseLifecycleListener((event) => {
      if (event.kind !== "opened" && event.identity) {
        const identity = event.identity;
        for (const state of sources.values()) {
          void Promise.allSettled(
            stateReadPools(state).map((pool) => closeReadResources(pool, identity.key)),
          )
            .then((results) =>
              throwSqliteLifecycleErrors(
                results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
                "Shared-state reader invalidation failed",
              ),
            )
            .catch((error: unknown) => {
              process.emitWarning(`Shared-state reader invalidation failed: ${String(error)}`);
            });
        }
      }
    });
    return sources;
  });
}

export async function retireIdleOpenClawStateReadWorkers(
  nativeSource: RetainedNativeWorkerSource,
): Promise<boolean> {
  const state = readRuntimes().get(nativeSource);
  if (!state) {
    return true;
  }
  if (state.operations.size > 0) {
    return false;
  }
  await closeReadPool(state);
  return true;
}

function readPool(state: ReadRuntime, admitted: boolean, awaitedOnly: boolean) {
  if ((state.sealed && !admitted) || state.closing) {
    throw new WorkerTaskError("Shared-state readers are closing", "unavailable");
  }
  const role = getDatabaseProcessRole();
  const retained =
    role !== "cli-oneshot" && (!awaitedOnly || state.pool !== undefined || role === "gateway");
  const key = retained ? "pool" : "awaitedPool";
  if (!state[key]) {
    state[key] = createStateReadPool(state.workerUrl, retained ? state.nativeSource : undefined);
  }
  return { pool: state[key], retained };
}

export function captureOpenClawStateReadSource(): Pick<StateReadSource, "createTransport" | "own"> {
  const captured = captureRuntimeWorkerSource(resolveRuntimeProcessEntrypointUrl("stateRead"));
  const nativeSource = captureRetainedNativeWorkerSource({
    runtimeGeneration: captured.runtimeGeneration,
  });
  const sources = readRuntimes();
  let runtime = sources.get(nativeSource);
  if (!runtime) {
    const created: ReadRuntime = {
      nativeSource,
      workerUrl: captured.moduleUrl,
      operations: new Set(),
      sealed: false,
    };
    nativeSource.retain(created, () => {
      created.sealed = true;
      if (!created.stopping) {
        created.stopping = Promise.resolve()
          .then(async () => {
            const results = await Promise.allSettled(
              [...created.operations].map((operation) =>
                Promise.resolve().then(() => operation.close()),
              ),
            );
            throwSqliteLifecycleErrors(
              results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
              "Shared-state reader source cleanup failed",
            );
            await closeReadPool(created);
            sources.delete(nativeSource);
          })
          .finally(() => {
            created.stopping = undefined;
          });
      }
      return created.stopping;
    });
    sources.set(nativeSource, created);
    runtime = created;
  }
  return new StateReadSource(runtime);
}

class StateReadSource {
  private readonly admitted = new Set<ReadOperation>();

  constructor(readonly state: ReadRuntime) {}

  createTransport(
    command: OpenClawStateReadCommand,
    onChunk?: OpenClawStateReadOptions["onChunk"],
    onChunkAsync?: OpenClawStateReadOptions["onChunkAsync"],
    awaitedOnly = false,
  ): Pick<StateReadTransport, "startValidateFresh" | "startRead" | "startClose"> {
    return new StateReadTransport(command, this, onChunk, onChunkAsync, awaitedOnly);
  }

  ownsAdmission(): boolean {
    return this.admitted.size > 0;
  }

  own(close: () => Promise<void>): () => void {
    const { state, admitted } = this;
    if (state.sealed || state.closing) {
      throw new WorkerTaskError("Shared-state readers are closing", "unavailable");
    }
    const inContext = AsyncLocalStorage.snapshot();
    const operation: ReadOperation = {
      close: () => inContext(close),
    };
    state.operations.add(operation);
    admitted.add(operation);
    return () => {
      state.operations.delete(operation);
      admitted.delete(operation);
    };
  }
}

type ReadTask = ReturnType<ReadPool["runTask"]>;

class StateReadTransport {
  private readonly tasks = new Map<ReadTask, { retire: boolean }>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private pendingChunks = 0;
  private chunksDrained: (() => void) | undefined;

  constructor(
    private readonly capturedCommand: OpenClawStateReadCommand,
    private readonly source: StateReadSource,
    private readonly onChunk?: OpenClawStateReadOptions["onChunk"],
    private readonly onChunkAsync?: OpenClawStateReadOptions["onChunkAsync"],
    private readonly awaitedOnly = false,
  ) {}

  private async closeTask(task: ReadTask): Promise<void> {
    await task.close(this.tasks.get(task)?.retire ? { retire: true } : undefined);
    this.tasks.delete(task);
  }

  private startRun(
    context: OpenClawStateWorkerContext,
    location: string,
    checkFreshAdmission: boolean,
    readCommand: OpenClawStateReadRequest["command"],
    authority: OpenClawStateReadAuthority,
    expectedIdentity?: string,
    snapshotRoot?: string,
    postgresSnapshot?: string,
    checkSnapshotRequirement?: true,
  ) {
    const { onChunk, onChunkAsync } = this;
    const trace = getActiveDiagnosticTraceContext();
    const emitPhase = trace ? createQueuedDiagnosticPhaseEmitter() : undefined;
    const postgresTrace = trace && emitPhase ? capturePostgresTrace(trace) : undefined;
    let releaseAdmission: (() => void) | undefined;
    const cleanup = { retire: true };
    try {
      if (this.closed) {
        throw new WorkerTaskError("Shared-state read transport is closed", "unavailable");
      }
      if (
        context.databaseEngineSelection &&
        Object.values(context.databaseEngineSelection.effectiveEngines).includes("postgres")
      ) {
        getPostgresPool();
      }
      const deadline = authority.cliAdmissionDeadlineNs;
      const hostBudget =
        checkFreshAdmission && deadline !== undefined && !threadsShareHostClock
          ? () => ({ input: deadline - process.hrtime.bigint() })
          : undefined;
      const request: OpenClawStateReadRequest = {
        ...(postgresTrace ? { postgresTrace } : {}),
        context: {
          databaseEngineSelection: context.databaseEngineSelection
            ? captureDatabaseEngineSelection(context.databaseEngineSelection)
            : undefined,
          environment: { ...context.environment },
          existingSchemaPath: context.existingSchemaPath,
          stateIntegrity: context.stateIntegrity,
          liveStateReads: context.liveStateReads,
        },
        databasePath: context.admission.databasePath,
        cliAdmissionDeadlineNs: hostBudget ? "host" : deadline,
        location,
        checkFreshAdmission,
        expectedIdentity,
        snapshotRoot,
        postgresSnapshot,
        checkSnapshotRequirement,
        command: readCommand,
      };
      const pool = readPool(this.source.state, this.source.ownsAdmission(), this.awaitedOnly);
      if (
        getDatabaseProcessRole() === "gateway" &&
        !getPluginExecutionFrame()?.canUseInteractiveStateReadCapacity
      ) {
        const { pendingTasks, maxWorkers } = pool.pool.getSnapshot();
        if (pendingTasks >= DEFAULT_WORKER_PENDING_TASKS - 2 * maxWorkers) {
          throw new WorkerTaskError(
            "worker task capacity reached (shared-state interactive reserve)",
            "overloaded",
          );
        }
      }
      const retireAfterRead =
        !pool.retained && !context.maintenanceScope && readCommand.type !== "admit";
      const releaseInPlace = retireAfterRead && getDatabaseProcessRole() === "cli-oneshot";
      const prepareDispatch = async () => {
        const physicalLocation = resolveSqliteDatabaseFilePath(location);
        try {
          const turn = acquireSqliteDatabaseAdmissionTurn(physicalLocation, [], undefined, () =>
            authority.assertCurrent(),
          );
          if (turn) {
            releaseAdmission = await turn;
          }
          authority.assertCurrent();
          if (expectedIdentity !== undefined) {
            const file = await stat(physicalLocation, { bigint: true });
            const created =
              expectedIdentity.startsWith("path:") && context.admission.createdIdentity;
            assertDatabaseFileIdentity(file, created || { key: expectedIdentity });
            if (created) {
              request.expectedIdentity = created.key;
            }
            authority.assertCurrent();
          }
          return request;
        } catch (error) {
          releaseAdmission?.();
          releaseAdmission = undefined;
          throw error;
        }
      };
      const task = pool.pool.runTask(
        prepareStateReadAdmission(context.admission.databasePath, authority, prepareDispatch),
        {
          signal: authority.signal,
          inputBytes: requestBytes(request),
          diagnosticOperation: readCommand.type,
          ...(onChunkAsync
            ? {
                onRequest: async (
                  value: unknown,
                  { signal: taskSignal }: { signal: AbortSignal },
                ) => {
                  const signal = AbortSignal.any([authority.signal, taskSignal]);
                  signal.throwIfAborted();
                  if (hostBudget && value === CLI_ADMISSION_BUDGET_REQUEST) {
                    return hostBudget();
                  }
                  authority.assertCurrent();
                  this.pendingChunks += 1;
                  try {
                    await onChunkAsync(value, signal);
                    signal.throwIfAborted();
                    authority.assertCurrent();
                    return { input: null, timeoutMs: 300_000 };
                  } finally {
                    this.pendingChunks -= 1;
                    if (this.pendingChunks === 0) {
                      this.chunksDrained?.();
                    }
                  }
                },
              }
            : onChunk || hostBudget
              ? {
                  onRequestSync(value: unknown) {
                    if (hostBudget && value === CLI_ADMISSION_BUDGET_REQUEST) {
                      authority.signal.throwIfAborted();
                      return hostBudget();
                    }
                    authority.assertCurrent();
                    if (!onChunk) {
                      throw new Error("Unexpected state read chunk");
                    }
                    onChunk(value);
                    return { input: null, timeoutMs: 300_000 };
                  },
                }
              : {}),
        },
      );
      this.tasks.set(task, cleanup);
      const result = (async (): Promise<OpenClawStateReadOutcome> => {
        let outcome: OpenClawStateReadOutcome;
        try {
          const reply = await task.result;
          const postgres = reply.postgres;
          if (postgres) {
            delete reply.postgres;
          }
          if (postgres && postgresTrace) {
            const { startedAt, durationMs, ...batch } = postgres;
            emitPhase?.(
              {
                name: "state.read",
                startedAt,
                endedAt: startedAt + durationMs,
                durationMs,
                details: { interval: true, outcome: reply.ok ? "ok" : "error" },
              },
              {
                ...batch,
                traceparent: postgresTrace.traceparent,
                ...(!reply.ok ? { failed: true as const } : {}),
              },
            );
          }
          outcome = decodeOpenClawStateReadReply(reply);
          cleanup.retire =
            (retireAfterRead && !releaseInPlace) ||
            Boolean(reply.nativeCleanupFailure) ||
            "error" in outcome;
        } catch (error) {
          cleanup.retire = !(
            error instanceof WorkerTaskQueueAbortError && error === authority.signal.reason
          );
          outcome = { error };
        }
        releaseAdmission?.();
        releaseAdmission = undefined;
        if (
          !("error" in outcome) &&
          (retireAfterRead || outcome.value.type === "source.snapshotRequired")
        ) {
          try {
            await this.closeTask(task);
            if (retireAfterRead && !cleanup.retire) {
              await closeReadResources(pool.pool);
            }
          } catch (error) {
            if (outcome.value.type === "source.snapshotRequired") {
              return { error, sourceAdmitted: false };
            }
            throw error;
          }
        }
        return outcome;
      })();
      return { task, result };
    } catch (error) {
      releaseAdmission?.();
      releaseAdmission = undefined;
      throw error;
    }
  }

  async startValidateFresh(
    context: OpenClawStateWorkerContext,
    authority: OpenClawStateReadAuthority,
  ): Promise<void> {
    const run = this.startRun(
      context,
      context.admission.databasePath,
      true,
      { type: "admit" },
      authority,
    );
    const read = await run.result;
    if ("error" in read) {
      throw read.error;
    }
    authority.assertCurrent();
    await this.closeTask(run.task);
  }
  async startRead(
    source: OpenClawStateReadLocation,
    authority: OpenClawStateReadAuthority,
  ): Promise<OpenClawStateReadOutcome> {
    return this.startRun(
      source.context,
      source.location,
      source.checkFreshAdmission,
      this.capturedCommand,
      authority,
      source.expectedIdentity,
      source.snapshotRoot,
      source.postgresSnapshot,
      source.checkSnapshotRequirement,
    ).result;
  }
  startClose(): Promise<void> {
    this.closed = true;
    if (this.closing) {
      return this.closing;
    }
    this.closing = (async () => {
      const releases = await Promise.allSettled(
        [...this.tasks.keys()].map((task) => this.closeTask(task)),
      );
      if (this.pendingChunks > 0) {
        await new Promise<void>((resolve) => {
          this.chunksDrained = resolve;
        });
      }
      throwSqliteLifecycleErrors(
        releases.flatMap((release) => (release.status === "rejected" ? [release.reason] : [])),
        "Shared-state reader task cleanup failed",
      );
    })().finally(() => {
      this.chunksDrained = undefined;
      this.closing = undefined;
    });
    return this.closing;
  }
}
