import "../shared/detached-async-context.js";
import { MessagePort, type Transferable } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  serveOwnedWorkerTasks as serveRuntimeWorkerTasks,
  type WorkerTaskHandler,
  type SynchronousWorkerTaskHandler,
} from "@openclaw/worker-runtime/worker";
import { scheduleOpenClawCompileCacheFlush } from "../../node-compile-cache.mjs";
import { loggingState } from "../logging/state.js";
import {
  applyAgentDatabaseReaderRequest,
  decodeAgentDatabaseReaderRequest,
  installDeletedAgentDatabaseFences,
} from "./agent-database-readers.js";
import { withDatabaseEngineSelection } from "./database-engine/context.js";
import type { DiagnosticWorkerRetainedData } from "./diagnostic-process-types.js";
import { bindPostgresPool, postgresPoolWorkerFailure } from "./postgres-sync/pool-state.js";
import {
  isSharedWorkerHostIsolate,
  runInHostedWorkerEndpoint,
  type HostedWorkerEndpoint,
  type HostedWorkerStart,
} from "./shared-worker-host-endpoint.js";
import { withSqliteDatabaseAdmissionExchange } from "./sqlite-database-admission-context.js";
import {
  bindSqliteDatabaseAdmissionUpstream,
  exchangeSqliteDatabaseAdmissions,
  withSqliteDatabaseAdmissionWait,
} from "./sqlite-worker-database-admission-relay.js";
import { cancelWorkerIdleGc, scheduleWorkerIdleGc } from "./worker-idle-gc.js";
import { serveWorkerMemorySamples } from "./worker-memory.js";
import { WORKER_TASK_PORT_MESSAGE, type WorkerTaskContext } from "./worker-task-transport.js";

export type { WorkerTaskChannel } from "@openclaw/worker-runtime/worker";

export function serveWorkerTasks<Output, Input = unknown>(
  handler: WorkerTaskHandler<Output, Input> | SynchronousWorkerTaskHandler<Output, Input>,
  options: {
    transferList?: (value: Output) => Transferable[];
    retireOnError?: boolean;
    idleGc?: false;
    retainedData?: () => readonly DiagnosticWorkerRetainedData[];
  } = {},
): HostedWorkerStart {
  return serveOwnedWorkerTasks(handler, options);
}

type OwnedWorkerTaskServerOptions<Output> = {
  transferList?: (value: Output) => Transferable[];
  closeResource?: (key?: string) => void | Promise<void>;
  encodeResourceError?: (error: unknown) => unknown;
  retireOnError?: boolean;
  idleGc?: false;
  retainedData?: () => readonly DiagnosticWorkerRetainedData[];
  releaseRetainedResources?: () => void | Promise<void>;
};

export function serveOwnedWorkerTasks<Output, Input = unknown>(
  handler: WorkerTaskHandler<Output, Input> | SynchronousWorkerTaskHandler<Output, Input>,
  options: OwnedWorkerTaskServerOptions<Output> = {},
): HostedWorkerStart {
  const start: HostedWorkerStart = (endpoint) => serve(handler, options, endpoint);
  if (!isSharedWorkerHostIsolate()) {
    serve(handler, options);
  }
  return start;
}

function serve<Output, Input>(
  handler: WorkerTaskHandler<Output, Input> | SynchronousWorkerTaskHandler<Output, Input>,
  options: OwnedWorkerTaskServerOptions<Output>,
  endpoint?: HostedWorkerEndpoint,
): void {
  let memoryPort: MessagePort;
  let taskPort: MessagePort | undefined = endpoint?.ready ? endpoint.port : undefined;
  let databaseAdmissionPort: MessagePort | undefined;
  let databaseAdmissionDeadlineAtMs: number | undefined;
  let databaseEngineSelection: WorkerTaskContext["databaseEngineSelection"];
  let memorySamples: ReturnType<typeof serveWorkerMemorySamples> | undefined;
  const runInEndpoint = <T>(operation: () => T): T =>
    endpoint ? runInHostedWorkerEndpoint(endpoint, operation) : operation();
  const runWithTaskContext = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    const run = async () => {
      const port = databaseAdmissionPort;
      if (!port) {
        return operation();
      }
      let active = true;
      try {
        return await withSqliteDatabaseAdmissionExchange(
          (admissions, location, create, observedLocation) => {
            if (!active) {
              throw new Error("SQLite admission facts outlived their worker task");
            }
            return exchangeSqliteDatabaseAdmissions(
              port,
              admissions,
              location,
              create,
              observedLocation,
            );
          },
          operation,
        );
      } finally {
        active = false;
      }
    };
    return databaseEngineSelection
      ? withDatabaseEngineSelection(databaseEngineSelection, run)
      : run();
  };
  const trackEndpointWork = <T>(run: () => T): T =>
    endpoint?.trackActiveWork ? endpoint.trackActiveWork(run) : run();
  if (endpoint) {
    endpoint.close = async () => {
      try {
        await runInEndpoint(() => options.releaseRetainedResources?.());
      } finally {
        databaseAdmissionPort?.close();
        endpoint.port.close();
      }
    };
  }
  serveRuntimeWorkerTasks<Output, WorkerTaskContext, Input>(
    typeof handler !== "function"
      ? {
          synchronousStateless: (input) =>
            trackEndpointWork(() => handler.synchronousStateless(input)),
        }
      : (input, channel, control) =>
          trackEndpointWork(() =>
            runInEndpoint(() =>
              withSqliteDatabaseAdmissionWait(
                {
                  deadlineAtMs: databaseAdmissionDeadlineAtMs,
                  assertActive: () => control.throwIfCancelled(),
                },
                () =>
                  runWithTaskContext(async () => {
                    const result = await handler(input, channel, control);
                    const failure = postgresPoolWorkerFailure();
                    if (failure) {
                      throw failure;
                    }
                    return result;
                  }),
              ),
            ),
          ),
    {
      ...options,
      get retireOnError() {
        return options.retireOnError || postgresPoolWorkerFailure() !== undefined;
      },
      closesBesideExecution: (key) => {
        const request = decodeAgentDatabaseReaderRequest(key);
        return request?.kind === "revive" || (request?.kind === "close" && request.deleted);
      },
      closeResource: (key) =>
        trackEndpointWork(() =>
          runInEndpoint(() =>
            runWithTaskContext(async () => {
              const request = decodeAgentDatabaseReaderRequest(key);
              if (!request && !options.closeResource) {
                throw new Error("Worker does not own retained resources");
              }
              if (request) {
                await applyAgentDatabaseReaderRequest(request);
              }
              if (!request || request.kind === "close") {
                await options.closeResource?.(key);
              }
            }),
          ),
        ),
    },
    {
      startupPort: endpoint?.port,
      onRetired: endpoint
        ? () => endpoint.fail("served module retired after a task failure")
        : undefined,
      selectStartupPort(message) {
        if (!isRecord(message) || message.type !== WORKER_TASK_PORT_MESSAGE) {
          return undefined;
        }
        if (!(message.port instanceof MessagePort)) {
          throw new Error("Retained worker task port is invalid");
        }
        taskPort = message.port;
        return taskPort;
      },
      initialize(port) {
        loggingState.forceConsoleToStderr = true;
        // The host relays worker stderr on its own event loop; stamp lines when the worker writes them.
        loggingState.consoleTimestampPrefix = true;
        memoryPort = port;
      },
      onReady() {
        taskPort?.postMessage({ status: "ready" }, []);
      },
      onMessage(sampleMemory) {
        if (sampleMemory && !memorySamples && !endpoint) {
          memorySamples = serveWorkerMemorySamples(memoryPort, options.retainedData);
        }
        cancelWorkerIdleGc();
      },
      installTaskContext(context) {
        memorySamples?.setTaskMetrics(context.collectWorkerMetrics === true);
        databaseAdmissionDeadlineAtMs = context.databaseAdmissionDeadlineAtMs;
        databaseEngineSelection = context.databaseEngineSelection;
        if (context.postgresPool) {
          bindPostgresPool(context.postgresPool);
        }
        installDeletedAgentDatabaseFences(context.deletedAgentDatabaseFences);
        if (context.databaseAdmissionPort) {
          bindSqliteDatabaseAdmissionUpstream(context.databaseAdmissionPort, endpoint);
        }
        databaseAdmissionPort ??= context.databaseAdmissionPort;
      },
      onIdle() {
        scheduleOpenClawCompileCacheFlush();
        if (options.idleGc !== false) {
          scheduleWorkerIdleGc();
        }
      },
      collectTaskDiagnostics: () => memorySamples?.collectTask(),
      onRetire() {
        cancelWorkerIdleGc();
        try {
          memorySamples?.close();
        } finally {
          databaseAdmissionPort?.close();
        }
      },
    },
  );
}
