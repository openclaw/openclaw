import { AsyncLocalStorage } from "node:async_hooks";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import path from "node:path";
import { MessageChannel, type Worker } from "node:worker_threads";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import {
  createWorkerIdleTimers,
  isWorkerIdleForPressure,
  WorkerTaskError,
} from "@openclaw/worker-runtime";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import type { SqliteReadOnlyDatabaseSource } from "../../infra/sqlite-snapshot-source.js";
import { markWorkerRetirement } from "../../infra/worker-cpu.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  registerOpenClawStateDatabaseAsyncResource,
} from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { resolveStateDir } from "../paths.js";
import { hasPendingSqliteArchiveWork } from "./session-accessor.sqlite-archive-queue.js";
import type {
  SqliteArchiveOperation,
  SqliteArchiveSessionRequest,
  SqliteArchiveSessionResponse,
} from "./session-accessor.sqlite-archive-types.js";
import {
  joinSqliteArchiveWorkerCleanup,
  SQLITE_ARCHIVE_TASK_TIMEOUT_MS,
  watchSqliteWorkerSettlement,
} from "./session-accessor.sqlite-archive-worker-lifetime.js";
import type {
  SqliteMutationWorkerTransport,
  WorkerCleanup,
} from "./session-accessor.sqlite-worker-transport.js";
import type {
  SessionColdWorkerData,
  SqliteArchiveMutationRequest,
} from "./session-cold-storage-worker.js";

type ArchiveConnection = {
  worker: Worker;
  exited: Promise<void>;
  didExit: boolean;
  operationId: number;
  idle: ReturnType<typeof createWorkerIdleTimers>;
  idleTimer?: NodeJS.Timeout;
  onPressure?: (critical: unknown) => void;
  failure?: Error;
  retiring?: Promise<void>;
};

const memoryPressure = diagnosticsChannel("openclaw.memory.critical");

function clearArchiveIdle(connection: ArchiveConnection) {
  connection.idle.clear(connection);
  if (connection.onPressure) {
    memoryPressure.unsubscribe(connection.onPressure);
    connection.onPressure = undefined;
  }
}

const sessions = resolveGlobalSingleton<{
  context: AsyncLocalStorage<ArchiveSession>;
  warm?: ArchiveSession;
}>(Symbol.for("openclaw.sqliteArchiveSessions"), () => ({
  context: new AsyncLocalStorage<ArchiveSession>(),
}));

export async function withSqliteTranscriptArchiveSession<T>(
  options: OpenClawAgentDatabaseOptions,
  run: () => Promise<T>,
): Promise<T> {
  const current = sessions.context.getStore();
  if (current?.matches(options)) {
    current.assertCurrent();
    return run();
  }
  const session = new ArchiveSession({ options });
  try {
    const result = await sessions.context.run(session, run);
    await session.release();
    return result;
  } catch (error) {
    await session.close();
    throw error;
  }
}

export async function withSqliteTranscriptArchiveInspection<T>(
  source: SqliteReadOnlyDatabaseSource,
  sourceStorePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const session = new ArchiveSession({ inspection: { source, sourceStorePath } });
  let result: T;
  try {
    result = await sessions.context.run(session, run);
  } catch (error) {
    try {
      await session.close();
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "SQLite inspection and cleanup failed",
        error,
      );
    }
    throw error;
  }
  await session.close();
  return result;
}

type SqliteArchiveResponseByOperation = {
  "legacy-worker-prompt-snapshot": Extract<
    SqliteArchiveSessionResponse,
    { type: "legacy-prompt-snapshot" }
  >;
  "cold-prepare": Extract<SqliteArchiveSessionResponse, { type: "cold-prepared" }>;
  materialize: Extract<SqliteArchiveSessionResponse, { type: "done" }>;
  publish: Extract<SqliteArchiveSessionResponse, { type: "published" }>;
  "read-page": Extract<SqliteArchiveSessionResponse, { type: "page-read" }>;
  "read-final": Extract<SqliteArchiveSessionResponse, { type: "final-read" }>;
};

export function runScopedSqliteArchiveOperation<Request extends SqliteArchiveOperation>(
  request: Request,
  createWorker: (data: object) => Worker,
  enqueue: <T>(run: () => Promise<T>) => Promise<T>,
): Promise<SqliteArchiveResponseByOperation[Request["operation"]]> | undefined;
export function runScopedSqliteArchiveOperation(
  request: SqliteArchiveOperation,
  createWorker: (data: object) => Worker,
  enqueue: <T>(run: () => Promise<T>) => Promise<T>,
): Promise<SqliteArchiveSessionResponse> | undefined {
  const session = sessions.context.getStore();
  return session ? enqueue(() => session.run(request, createWorker)) : undefined;
}

export function runScopedSqliteArchiveMutation<T>(
  data: SessionColdWorkerData,
  createWorker: (data: object) => Worker,
  run: (transport: Extract<SqliteMutationWorkerTransport, { kind: "pooled" }>) => Promise<T>,
): Promise<T> {
  const session = sessions.context.getStore();
  if (!session) {
    throw new Error("SQLite cold mutation requires its captured database scope");
  }
  return session.mutate(data, createWorker, run);
}

type ArchiveInspectionOwner = {
  inspection: { source: SqliteReadOnlyDatabaseSource; sourceStorePath: string };
};

type ArchiveSessionOwner =
  | ArchiveInspectionOwner
  | {
      options: { agentId: string; path: string; env: { OPENCLAW_STATE_DIR: string } };
      state: ReturnType<typeof captureOpenClawStateDatabaseReadAdmission>;
      unregisterAgent: () => void;
      unregisterState: () => void;
    };

class ArchiveSession {
  private readonly owner: ArchiveSessionOwner;
  private connection?: ArchiveConnection;
  private dispatched?: Promise<unknown>;
  private revoked = false;
  private released = false;

  constructor(input: { options: OpenClawAgentDatabaseOptions } | ArchiveInspectionOwner) {
    if ("inspection" in input) {
      input.inspection.source.assertCurrent();
      this.owner = input;
      return;
    }
    const { options } = input;
    const env = { ...(options.env ?? process.env) };
    env.OPENCLAW_STATE_DIR = resolveStateDir(env);
    const capturedOptions = {
      agentId: normalizeAgentId(options.agentId),
      env: { OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR },
      path: resolveOpenClawAgentSqlitePath({ ...options, env }),
    };
    const state = captureOpenClawStateDatabaseReadAdmission(
      options.database?.path ?? resolveOpenClawStateSqlitePath(env),
    );
    const unregisterAgent = registerOpenClawAgentDatabaseAsyncResource({
      agentId: capturedOptions.agentId,
      path: capturedOptions.path,
      revoke: () => {
        this.revoked = true;
      },
      close: () => this.close(),
    });
    try {
      const unregisterState = registerOpenClawStateDatabaseAsyncResource({
        admission: state,
        close: () => this.close(),
      });
      this.owner = { options: capturedOptions, state, unregisterAgent, unregisterState };
    } catch (error) {
      unregisterAgent();
      throw error;
    }
  }

  matches(options: OpenClawAgentDatabaseOptions): boolean {
    const owner = this.owner;
    return (
      !("inspection" in owner) &&
      !this.revoked &&
      !this.released &&
      owner.options.agentId === normalizeAgentId(options.agentId) &&
      owner.options.path === resolveOpenClawAgentSqlitePath(options) &&
      owner.state.databasePath ===
        path.resolve(options.database?.path ?? resolveOpenClawStateSqlitePath(options.env))
    );
  }

  assertCurrent(): void {
    if (this.revoked || this.released) {
      throw new Error("SQLite archive session was revoked");
    }
    if ("inspection" in this.owner) {
      this.owner.inspection.source.assertCurrent();
    } else {
      this.owner.state.assertCurrent();
    }
  }

  async run(
    request: SqliteArchiveOperation,
    createWorker: (data: object) => Worker,
  ): Promise<SqliteArchiveSessionResponse> {
    this.assertCurrent();
    const owner = this.owner;
    if ("inspection" in owner) {
      if (request.operation !== "legacy-worker-prompt-snapshot") {
        throw new Error("SQLite inspection session only permits transcript inspection");
      }
    } else if (
      request.operation === "legacy-worker-prompt-snapshot" ||
      (request.operation === "cold-prepare"
        ? !this.matches(request.input.databaseOptions)
        : request.plans.some(
            (plan) =>
              normalizeAgentId(plan.agentId) !== owner.options.agentId ||
              path.resolve(plan.databasePath) !== owner.options.path,
          ))
    ) {
      throw new Error("SQLite archive request changed its captured database owner");
    }
    const result = await this.use(
      createWorker,
      (connection) =>
        new Promise<SqliteArchiveSessionResponse>((resolve, reject) => {
          const deadline = setTimeout(() => {
            connection.failure ??= new WorkerTaskError(
              "Session archiving took longer than 3 minutes. Wait for it to stop, then retry; if it remains stuck, restart the Gateway.",
              "timeout",
            );
            createSubsystemLogger("session-sqlite").warn(connection.failure.message);
            watchSqliteWorkerSettlement(connection.exited);
            void connection.worker.terminate().catch(() => {});
          }, SQLITE_ARCHIVE_TASK_TIMEOUT_MS);
          const cleanup = () => {
            clearTimeout(deadline);
            connection.worker.off("message", receive);
            connection.worker.off("exit", exit);
          };
          const receive = (
            response:
              | SqliteArchiveSessionResponse
              | { type: "archive-temporary-file" }
              | { status: "memory" },
          ) => {
            if (
              "status" in response ||
              response.type === "archive-temporary-file" ||
              connection.failure
            ) {
              return;
            }
            cleanup();
            resolve(response);
          };
          const exit = () => {
            cleanup();
            reject(
              connection.failure ??
                new Error("SQLite archive Worker exited before operation settlement"),
            );
          };
          connection.worker.on("message", receive);
          connection.worker.once("exit", exit);
          try {
            this.assertCurrent();
            if (connection.failure || connection.didExit) {
              throw connection.failure ?? new Error("SQLite archive Worker has exited");
            }
            connection.worker.postMessage(
              {
                ...request,
                type: "archive-operation",
              } satisfies SqliteArchiveSessionRequest,
              [],
            );
          } catch (error) {
            cleanup();
            reject(toStringifiedError(error));
          }
        }),
    );
    if (result.type === "published" && result.results.some((entry) => entry.error !== undefined)) {
      await this.retire();
    }
    this.assertCurrent();
    return result;
  }

  async mutate<T>(
    data: SessionColdWorkerData,
    createWorker: (data: object) => Worker,
    run: (transport: Extract<SqliteMutationWorkerTransport, { kind: "pooled" }>) => Promise<T>,
  ): Promise<T> {
    if (!this.matches(data.plan.databaseOptions)) {
      throw new Error("SQLite cold mutation changed its captured database owner");
    }
    return this.use(createWorker, async (connection) => {
      const { port1: channel, port2 } = new MessageChannel();
      const operationId = ++connection.operationId;
      let completed = false;
      const completion = createDeferredCore<WorkerCleanup>();
      channel.on("message", (message: WorkerCleanup & { type: string }) => {
        if (message.type === "closed") {
          completed = true;
          completion.resolve(message);
        }
      });
      const exited = () =>
        completion.reject(
          connection.failure ?? new Error("SQLite cold mutation exited before cleanup"),
        );
      const closed = () => {
        if (!completed) {
          exited();
        }
      };
      connection.worker.once("exit", exited);
      channel.once("close", closed);
      try {
        this.assertCurrent();
        const result = run({
          kind: "pooled",
          channel,
          threadId: connection.worker.threadId,
          initialOperationId: operationId,
          completion: completion.promise,
          terminate: async () => {
            if (!completed && !connection.didExit) {
              connection.failure ??= new Error("SQLite cold mutation was terminated");
              await connection.worker.terminate();
              await connection.exited;
            }
          },
        });
        try {
          connection.worker.postMessage(
            {
              type: "cold-mutation",
              operationId,
              data,
              port: port2,
            } satisfies SqliteArchiveMutationRequest,
            [port2],
          );
        } catch (error) {
          completion.reject(toStringifiedError(error));
        }
        return await result;
      } finally {
        connection.worker.off("exit", exited);
        channel.off("close", closed);
        channel.close();
        port2.close();
      }
    });
  }

  private async use<T>(
    createWorker: (data: object) => Worker,
    run: (connection: ArchiveConnection) => Promise<T>,
  ): Promise<T> {
    this.assertCurrent();
    const owner = this.owner;
    const inspection = "inspection" in owner;
    const previous = inspection ? undefined : sessions.warm;
    if (previous && previous !== this) {
      const previousOwner = previous.owner;
      if (previous.connection) {
        clearArchiveIdle(previous.connection);
      }
      if (
        !("inspection" in owner) &&
        !("inspection" in previousOwner) &&
        !previous.revoked &&
        previousOwner.options.env.OPENCLAW_STATE_DIR === owner.options.env.OPENCLAW_STATE_DIR &&
        !previous.connection?.retiring &&
        !previous.connection?.failure &&
        !previous.connection?.didExit
      ) {
        this.connection = previous.connection;
        previous.connection = undefined;
        sessions.warm = this;
      } else {
        await previous.retire();
      }
      if (previous.released) {
        await previous.close();
      }
    }
    this.assertCurrent();
    if (this.connection) {
      clearArchiveIdle(this.connection);
    }
    await this.connection?.retiring;
    this.assertCurrent();
    const connection = (this.connection ??= this.start(createWorker));
    if (!inspection) {
      sessions.warm = this;
    }
    connection.worker.ref();
    const dispatched = Promise.resolve().then(() => run(connection));
    this.dispatched = dispatched;
    try {
      const result = await dispatched;
      this.assertCurrent();
      return result;
    } catch (error) {
      if (inspection) {
        connection.failure ??= toStringifiedError(error);
      }
      await this.retire();
      throw error;
    } finally {
      if (this.dispatched === dispatched) {
        this.dispatched = undefined;
      }
      if (!inspection && !connection.retiring && !connection.didExit && !connection.failure) {
        connection.idle.arm(connection, 5 * 60_000, () =>
          this.retireIdle(connection, "idle_timeout"),
        );
      }
    }
  }

  private retireIdle(connection: ArchiveConnection, reason: "idle_timeout" | "memory_pressure") {
    markWorkerRetirement(connection.worker, reason);
    void (this.released ? this.close() : this.retire()).catch((error: unknown) => {
      process.emitWarning(`SQLite archive worker retirement failed: ${String(error)}`);
    });
  }

  private start(createWorker: (data: object) => Worker): ArchiveConnection {
    const owner = this.owner;
    const worker = createWorker({
      type: "sqlite-transcript-archive-v2",
      operation: "archive-session",
      ...("inspection" in owner
        ? {
            inspection: {
              location: owner.inspection.source.location,
              admission: owner.inspection.source.admission,
              sourceStorePath: owner.inspection.sourceStorePath,
            },
          }
        : { env: owner.options.env }),
    });
    const connection: ArchiveConnection = {
      worker,
      didExit: false,
      exited: Promise.resolve(),
      operationId: 0,
      idle: createWorkerIdleTimers(runInDetachedAsyncContext),
    };
    worker.on("error", (error) => {
      connection.failure ??= toStringifiedError(error);
    });
    worker.on("messageerror", (error) => {
      connection.failure ??= toStringifiedError(error);
      void worker.terminate();
    });
    connection.exited = new Promise((resolve) => {
      worker.once("exit", (code) => {
        clearArchiveIdle(connection);
        connection.didExit = true;
        if (code !== 0) {
          connection.failure ??= new Error(`SQLite archive Worker exited with code ${code}`);
        }
        resolve();
      });
    });
    return connection;
  }

  private retire(): Promise<void> {
    const connection = this.connection;
    if (!connection) {
      return Promise.resolve();
    }
    clearArchiveIdle(connection);
    return (connection.retiring ??= (async () => {
      await this.dispatched?.catch(() => {});
      connection.worker.ref();
      if (!connection.didExit) {
        try {
          connection.worker.postMessage({ type: "close" }, []);
        } catch (error) {
          if ("inspection" in this.owner) {
            const closeError = toStringifiedError(error);
            connection.failure = connection.failure
              ? createSqliteLifecycleAggregateError(
                  [connection.failure, closeError],
                  "SQLite inspection worker retirement failed",
                  connection.failure,
                )
              : closeError;
            watchSqliteWorkerSettlement(connection.exited);
            try {
              await connection.worker.terminate();
            } catch (terminationError) {
              connection.failure = createSqliteLifecycleAggregateError(
                [connection.failure, terminationError],
                "SQLite inspection worker retirement failed",
                connection.failure,
              );
            }
          } else {
            await connection.worker.terminate();
          }
        }
      }
      await connection.exited;
      await joinSqliteArchiveWorkerCleanup(connection.worker);
      connection.worker.removeAllListeners();
      if (this.connection === connection) {
        this.connection = undefined;
      }
      if (sessions.warm === this) {
        sessions.warm = undefined;
      }
      if ("inspection" in this.owner && connection.failure) {
        throw connection.failure;
      }
    })());
  }

  async release(): Promise<void> {
    this.released = true;
    if ("inspection" in this.owner) {
      await this.close();
      return;
    }
    const connection = this.connection;
    if (
      connection &&
      !this.revoked &&
      !connection.retiring &&
      !connection.didExit &&
      !connection.failure
    ) {
      const idleSince = performance.now();
      const onPressure = (critical: unknown) => {
        if (
          connection.onPressure === onPressure &&
          sessions.warm === this &&
          !this.revoked &&
          !connection.failure &&
          !hasPendingSqliteArchiveWork() &&
          isWorkerIdleForPressure(idleSince, critical === true)
        ) {
          this.retireIdle(connection, "memory_pressure");
        }
      };
      connection.onPressure = onPressure;
      memoryPressure.subscribe(onPressure);
      connection.worker.unref();
      return;
    }
    await this.close();
  }

  async close(): Promise<void> {
    this.revoked = true;
    await this.retire();
    if (!("inspection" in this.owner)) {
      this.owner.unregisterAgent();
      this.owner.unregisterState();
    }
  }
}
