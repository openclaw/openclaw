import { AsyncLocalStorage } from "node:async_hooks";
import {
  MessageChannel,
  receiveMessageOnPort,
  SHARE_ENV,
  type MessagePort,
  type Worker,
  type WorkerOptions,
} from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { createSpawnBrokerHost, type SpawnBrokerHost } from "../process/spawn-broker/host.js";
import { attachBrokerNativeResource } from "../process/spawn-broker/resource-client.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureSqliteWorkerEnvironmentData } from "./bun-sqlite-library.js";
import { materializeErrorStack } from "./error-graph-internal.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import {
  captureRuntimeWorkerSource,
  resolveRuntimeWorkerGenerationUrl,
  type RuntimeWorkerGeneration,
} from "./runtime-worker-generation.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import {
  captureSqliteDatabaseAdmissions,
  createSqliteDatabaseAdmissionCursor,
  type SqliteDatabaseAdmissionCursor,
} from "./sqlite-database-admission.js";
import { createCpuTrackedWorker, receiveWorkerMemoryPort } from "./worker-cpu.js";
import { captureWorkerMemoryBudgetEnvironmentData } from "./worker-memory-budget.js";
import { observeWorkerMessage, workerMessagePayloadBytes } from "./worker-message-metrics.js";
import { NativeWorker } from "./worker-native-handle.js";
import {
  NATIVE_WORKER_LIFETIMES_KEY,
  type NativeWorkerReply,
  type NativeWorkerRuntime,
  type NativeWorkerResourceDescriptor,
  type NativeWorkerResourceConnection,
  type NativeWorkerTaskPorts,
  type RetainedNativeWorker,
} from "./worker-native-lifecycle.types.js";
import { nativePortIsOpen } from "./worker-native-port.js";

type NativeRuntime = NativeWorkerRuntime & {
  databaseAdmissionCursor: SqliteDatabaseAdmissionCursor;
  handles: Map<number, NativeWorker>;
  close(): Promise<void>;
};

export type RetainedNativeWorkerSource = {
  readonly hasActiveWorkers: boolean;
  /** File paths of live workers; `undefined` when a worker's code has no path. */
  activeWorkerPaths(): (string | undefined)[];
  create(
    filename: string | URL,
    options?: WorkerOptions,
    resource?: NativeWorkerResourceDescriptor,
    taskPorts?: NativeWorkerTaskPorts,
  ): RetainedNativeWorker;
  captureResource(
    moduleUrl: URL,
    workerDataKey: string,
    input?: unknown,
    connect?: () => NativeWorkerResourceConnection,
  ): NativeWorkerResourceDescriptor;
  /** Domain custody can outlive disposable execution workers and their source close. */
  captureIndependentResource(
    moduleUrl: URL,
    input?: unknown,
  ): Promise<{
    port: MessagePort;
    ref(this: void): void;
    unref(this: void): void;
    retainBrokerUntilProcessExit(this: void): void;
    close(): Promise<void>;
  }>;
  /** The domain joins admitted work and its resources before shared native cleanup. */
  retain(owner: object, closeOwner: () => Promise<void>): void;
  /** Stop remaining shared-host endpoints only after the domains using them have drained. */
  retainSharedHost(closeEndpoints: () => Promise<void>): void;
  /** Join an idle broker without closing registered domains or their independent work. */
  retireIdleBroker(): Promise<boolean>;
  /** Let successive native captures reuse the broker before attempting to join it. */
  scheduleIdleBrokerRetirement(): void;
};

type NativeBrokerLifetime = {
  host?: SpawnBrokerHost;
  closing?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  retainedUntilProcessExit?: boolean;
};

type NativeSource = RetainedNativeWorkerSource & {
  moduleUrl: URL;
  runtimeGeneration?: RuntimeWorkerGeneration;
  runtime?: NativeRuntime;
  broker: NativeBrokerLifetime;
  brokerModuleUrl: URL;
  closing: boolean;
  close(): Promise<void>;
};

const lifetime = resolveGlobalSingleton(
  NATIVE_WORKER_LIFETIMES_KEY,
  (): {
    nextId: number;
    sources: WeakMap<RuntimeWorkerGeneration, NativeSource>;
    defaultSource?: NativeSource;
    defaultBroker: NativeBrokerLifetime;
  } => ({
    nextId: 0,
    sources: new WeakMap(),
    defaultBroker: {},
  }),
  closeDefaultRetainedNativeWorkerSource,
  "native-workers",
);

/** Terminal process cleanup joins the existing unbound owner without starting another. */
export async function closeDefaultRetainedNativeWorkerSource(): Promise<void> {
  await lifetime.defaultSource?.close();
}

function forgetNativeSource(source: NativeSource): void {
  if (source.runtimeGeneration) {
    if (lifetime.sources.get(source.runtimeGeneration) === source) {
      lifetime.sources.delete(source.runtimeGeneration);
    }
  } else if (lifetime.defaultSource === source) {
    lifetime.defaultSource = undefined;
  }
}

function nativeCleanupFailures(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}

const NATIVE_BROKER_IDLE_MS = 60_000;

function nativeResourceBroker(source: NativeSource): SpawnBrokerHost {
  clearTimeout(source.broker.idleTimer);
  source.broker.idleTimer = undefined;
  return (source.broker.host ??= runInDetachedAsyncContext(() =>
    createSpawnBrokerHost({ nativeResources: true, workerUrl: source.brokerModuleUrl }),
  ));
}

async function retireNativeResourceBroker(source: NativeSource): Promise<boolean> {
  const brokerLifetime = source.broker;
  clearTimeout(brokerLifetime.idleTimer);
  brokerLifetime.idleTimer = undefined;
  // Publish each join before yielding so concurrent release hooks cannot replace it.
  while (brokerLifetime.closing) {
    await brokerLifetime.closing;
  }
  if (
    source.hasActiveWorkers ||
    brokerLifetime.retainedUntilProcessExit ||
    brokerLifetime.host?.hasOpenNativeResourceClaims
  ) {
    return false;
  }
  const broker = brokerLifetime.host;
  if (!broker) {
    return true;
  }
  brokerLifetime.host = undefined;
  await (brokerLifetime.closing = broker.close());
  brokerLifetime.closing = undefined;
  return true;
}

function nativeRuntime(source: NativeSource): NativeRuntime {
  if (source.closing) {
    throw new Error("Native worker source is closing");
  }
  const existing = source.runtime;
  if (existing) {
    if (existing.failure) {
      throw existing.failure;
    }
    return existing;
  }
  return runInDetachedAsyncContext(() => {
    const { port1, port2 } = new MessageChannel();
    const url = source.moduleUrl;
    const databaseAdmissionCursor = createSqliteDatabaseAdmissionCursor();
    captureSqliteDatabaseAdmissions(databaseAdmissionCursor);
    let worker: Worker;
    try {
      worker = createCpuTrackedWorker(url, {
        execArgv: resolveRuntimeWorkerThreadExecArgv(url),
        env: SHARE_ENV,
        workerData: { port: port2 },
        transferList: [port2],
      });
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    const handles = new Map<number, NativeWorker>();
    const ownerJoined = createDeferredCore();
    void ownerJoined.promise.catch(() => undefined);
    let terminating = false;
    const terminateOwner = () => {
      if (terminating) {
        return;
      }
      terminating = true;
      worker.ref();
      port1.ref();
      try {
        void worker.terminate().catch(ownerJoined.reject);
      } catch (error) {
        ownerJoined.reject(error);
      }
    };
    const receive = (reply: NativeWorkerReply) => {
      observeWorkerMessage(reply, "from_worker", "lifecycle");
      handles.get(reply.id)?.receive(reply);
    };
    const readControlMessage = () => receiveMessageOnPort(port1);
    const runtime: NativeRuntime = {
      databaseAdmissionCursor,
      handles,
      service() {
        for (;;) {
          const next = runWithMainThreadTask("worker:control-decode", readControlMessage);
          if (!next) {
            break;
          }
          receive(next.message);
        }
        // Resource callbacks can add or retire handles during this pass.
        const resourceHandles = [...handles.values()];
        for (const handle of resourceHandles) {
          handle.serviceTaskPort();
          handle.serviceResource();
        }
        if (runtime.failure) {
          return;
        }
        let channelOpen: boolean;
        try {
          channelOpen = nativePortIsOpen(port1);
        } catch (error) {
          fail(new Error("Native worker lifetime channel observation failed", { cause: error }));
          terminateOwner();
          return;
        }
        if (!channelOpen) {
          // Channel loss rejects callers, but only the separate native receipt
          // releases Worker or child-process custody.
          fail(new Error("Native worker lifetime channel closed"));
          terminateOwner();
          return;
        }
        source.broker.host?.serviceNativeResources();
      },
      post(message, transfers = []) {
        if (runtime.failure) {
          throw runtime.failure;
        }
        const bytes = workerMessagePayloadBytes(message);
        port1.postMessage(message, transfers);
        observeWorkerMessage(message, "to_worker", "lifecycle", bytes ?? null);
      },
      resourceBroker() {
        return nativeResourceBroker(source);
      },
      refreshReference() {
        if ([...handles.values()].some((handle) => handle.needsReference)) {
          worker.ref();
          port1.ref();
        } else {
          worker.unref();
          port1.unref();
        }
      },
      close() {
        runtime.failure ??= new Error("Native worker lifetime owner is closing");
        materializeErrorStack(runtime.failure);
        terminateOwner();
        return ownerJoined.promise;
      },
    };
    const fail = (error: unknown) => {
      if (runtime.failure) {
        return;
      }
      runtime.failure = toErrorObject(error, "Native worker lifetime owner failed");
      materializeErrorStack(runtime.failure);
      for (const handle of handles.values()) {
        handle.ownerFailed(runtime.failure);
      }
    };
    port1.on("message", receive);
    port1.on("messageerror", (error) => {
      try {
        fail(error);
      } finally {
        // A broken control channel is not an exit; only the actual owner join releases custody.
        terminateOwner();
      }
    });
    worker.on("message", (message: unknown) => receiveWorkerMemoryPort(worker, message));
    worker.on("error", fail);
    worker.once("exit", () => {
      // Runtime teardown recursively joins descendant Workers. The extra turn also
      // observes Bun's own parent-side join after its close callback returns.
      setImmediate(() => {
        const error = runtime.failure ?? new Error("Native worker lifetime owner exited");
        materializeErrorStack(error);
        runtime.failure = error;
        source.closing = true;
        for (const handle of handles.values()) {
          handle.ownerJoined(error);
        }
        port1.close();
        ownerJoined.resolve();
      });
    });
    source.runtime = runtime;
    runtime.refreshReference();
    return runtime;
  });
}

/** Capture before queues; explicit undefined preserves an intentionally unbound lifetime. */
export function captureRetainedNativeWorkerSource(options?: {
  runtimeGeneration?: RuntimeWorkerGeneration;
}): RetainedNativeWorkerSource {
  const supervisor = resolveRuntimeProcessEntrypointUrl("workerNativeLifecycle");
  const captured =
    options === undefined
      ? captureRuntimeWorkerSource(supervisor)
      : {
          moduleUrl: resolveRuntimeWorkerGenerationUrl(supervisor, options.runtimeGeneration),
          runtimeGeneration: options.runtimeGeneration,
        };
  const existing = captured.runtimeGeneration
    ? lifetime.sources.get(captured.runtimeGeneration)
    : lifetime.defaultSource;
  if (existing) {
    return existing;
  }
  // Failed or sealed authority stays terminal; only a fresh source may replace its broker.
  if (!captured.runtimeGeneration && lifetime.defaultBroker.host?.nativeResourceAdmissionClosed) {
    lifetime.defaultBroker = {};
  }
  const source: NativeSource = {
    ...captured,
    broker: captured.runtimeGeneration ? {} : lifetime.defaultBroker,
    brokerModuleUrl: resolveRuntimeWorkerGenerationUrl(
      resolveRuntimeProcessEntrypointUrl("spawnBroker"),
      captured.runtimeGeneration,
    ),
    closing: false,
    get hasActiveWorkers() {
      return Boolean(source.runtime?.handles.size);
    },
    activeWorkerPaths() {
      return [...(source.runtime?.handles.values() ?? [])].map((worker) => worker.sourcePath);
    },
    retireIdleBroker() {
      return retireNativeResourceBroker(source);
    },
    scheduleIdleBrokerRetirement() {
      const broker = source.broker;
      if (
        broker.idleTimer ||
        !broker.host ||
        broker.retainedUntilProcessExit ||
        broker.host.hasOpenNativeResourceClaims
      ) {
        return;
      }
      broker.idleTimer = runInDetachedAsyncContext(() =>
        setTimeout(function retireNativeBrokerAfterIdle() {
          broker.idleTimer = undefined;
          void retireNativeResourceBroker(source).catch((error: unknown) =>
            process.emitWarning(`Native resource broker retirement failed: ${String(error)}`),
          );
        }, NATIVE_BROKER_IDLE_MS).unref(),
      );
    },
    close() {
      return (closingOwners ??= Promise.resolve().then(async () => {
        try {
          const results = await Promise.allSettled([...owners.values()].map((close) => close()));
          const errors = nativeCleanupFailures(results);
          if (errors.length) {
            throw new AggregateError(errors, "Native worker execution owner cleanup failed");
          }
          await closeSharedHost?.();
          if (source.hasActiveWorkers) {
            throw new Error("Native worker execution owners have not joined");
          }
          source.closing = true;
          await source.runtime?.close();
          // Host cache/recovery leases retain physical resources independently of execution.
          await retireNativeResourceBroker(source);
          forgetNativeSource(source);
          owners.clear();
        } catch (error) {
          // Refused settlement is retryable; actual native teardown remains terminal.
          if (!source.closing) {
            closingOwners = undefined;
          }
          materializeErrorStack(error);
          throw error;
        }
      }));
    },
    create(filename, workerOptions, resource, taskPorts) {
      try {
        return startNativeWorker(
          nativeRuntime(source),
          filename,
          workerOptions ?? {},
          resource,
          taskPorts,
        );
      } catch (error) {
        taskPorts?.host.close();
        taskPorts?.worker.close();
        throw error;
      }
    },
    async captureIndependentResource(moduleUrl, input) {
      await source.broker.closing;
      if (source.closing) {
        throw new Error("Native worker source is closing");
      }
      const broker = nativeResourceBroker(source);
      const { port1, port2 } = new MessageChannel();
      const created = createDeferredCore();
      const fail = (error: Error) => {
        created.reject(error);
        port2.close();
      };
      const lease = broker.captureNativeResource(
        {
          moduleUrl: String(
            resolveRuntimeWorkerGenerationUrl(moduleUrl, captured.runtimeGeneration),
          ),
          input,
          ownerPort: false,
        },
        {
          message(response) {
            if (response.type === "resource-created") {
              created.resolve();
            }
          },
          failed: fail,
        },
      );
      const attachment = attachBrokerNativeResource(
        lease.attachment,
        port1,
        (response) => lease.receive(response),
        fail,
      );
      let closed = false;
      let closing = false;
      const resource = {
        port: port2,
        ref() {
          lease.setReferenced(true);
          port2.ref();
        },
        unref() {
          // A late operation acknowledgment cannot release an in-progress close.
          if (closing) {
            return;
          }
          lease.setReferenced(false);
          port2.unref();
        },
        retainBrokerUntilProcessExit() {
          // Loaded native images retain physical tokens after domain ports close.
          // The broker already unrefs idle handles and joins on the host's real exit.
          source.broker.retainedUntilProcessExit = true;
        },
        async close() {
          if (closed) {
            return;
          }
          closing = true;
          resource.ref();
          if (!attachment.dispatched) {
            lease.abandonUnattached();
          } else {
            await attachment.close();
            await lease.close();
            lease.release();
          }
          attachment.dispose();
          port1.close();
          port2.close();
          closed = true;
          owners.delete(resource);
          if (source.closing) {
            await retireNativeResourceBroker(source);
          }
        },
      };
      try {
        await created.promise;
        return resource;
      } catch (error) {
        try {
          await resource.close();
        } catch (cleanupError) {
          // A failed constructor cannot return its close obligation to the caller.
          source.retain(resource, () => resource.close());
          throw new AggregateError(
            [error, cleanupError],
            "Native resource creation cleanup failed",
            { cause: cleanupError },
          );
        }
        throw error;
      }
    },
    captureResource(moduleUrl, workerDataKey, input, connect) {
      const inContext = AsyncLocalStorage.snapshot();
      return Object.freeze({
        moduleUrl: String(resolveRuntimeWorkerGenerationUrl(moduleUrl, captured.runtimeGeneration)),
        workerDataKey,
        input: input === undefined ? undefined : structuredClone(input),
        connect: connect
          ? () =>
              inContext(() => {
                const connection = connect();
                const decode = connection.decodeCloseError?.bind(connection);
                return {
                  port: connection.port,
                  service: () => inContext(() => connection.service()),
                  dispose: () => inContext(() => connection.dispose()),
                  decodeCloseError: decode
                    ? (payload: unknown) => inContext(() => decode(payload))
                    : undefined,
                };
              })
          : undefined,
      });
    },
    retainSharedHost(closeEndpoints) {
      closeSharedHost = closeEndpoints;
    },
    retain(owner, closeOwner) {
      owners.set(owner, closeOwner);
      captured.runtimeGeneration?.retain(source, () => source.close());
    },
  };
  let closeSharedHost: (() => Promise<void>) | undefined;
  const owners = new Map<object, () => Promise<void>>();
  let closingOwners: Promise<void> | undefined;
  if (captured.runtimeGeneration) {
    lifetime.sources.set(captured.runtimeGeneration, source);
  } else {
    lifetime.defaultSource = source;
  }
  return source;
}

/** Existing execution owners retain their queues; this capability owns only physical Worker lifetime. */
export function createRetainedNativeWorker(
  filename: string | URL,
  options: WorkerOptions = {},
  source?: RetainedNativeWorkerSource,
  resource?: NativeWorkerResourceDescriptor,
  taskPorts?: NativeWorkerTaskPorts,
): RetainedNativeWorker {
  try {
    const owner = source ?? captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
    return owner.create(filename, options, resource, taskPorts);
  } catch (error) {
    taskPorts?.host.close();
    taskPorts?.worker.close();
    throw error;
  }
}

function startNativeWorker(
  runtime: NativeRuntime,
  filename: string | URL,
  options: WorkerOptions,
  resource?: NativeWorkerResourceDescriptor,
  taskPorts?: NativeWorkerTaskPorts,
): RetainedNativeWorker {
  const id = ++lifetime.nextId;
  let resourceConnection: NativeWorkerResourceConnection | undefined;
  let handle: NativeWorker | undefined;
  let capturedAdmissions = false;
  try {
    resourceConnection = resource?.connect?.();
    handle = new NativeWorker(
      runtime,
      id,
      filename,
      options.eval === true,
      resource !== undefined,
      resourceConnection,
      taskPorts?.host,
    );
    const { env, transferList = [], ...captured } = options;
    runtime.handles.set(id, handle);
    const retainedResource = resource ? handle.attachResource(resource) : undefined;
    const databaseAdmissions = captureSqliteDatabaseAdmissions(runtime.databaseAdmissionCursor);
    capturedAdmissions = true;
    runtime.post(
      {
        type: "create",
        id,
        filename: { kind: filename instanceof URL ? "url" : "path", value: String(filename) },
        environmentData: [
          ...captureSqliteWorkerEnvironmentData(databaseAdmissions),
          captureWorkerMemoryBudgetEnvironmentData(),
        ],
        options: {
          ...captured,
          environment: { ...(env === SHARE_ENV ? process.env : (env ?? process.env)) },
          shareEnvironment: env === SHARE_ENV,
        },
        transferList: [...transferList],
        resource: retainedResource,
        taskPort: taskPorts?.worker,
      },
      taskPorts ? [...transferList, taskPorts.worker] : transferList,
    );
  } catch (error) {
    if (capturedAdmissions) {
      runtime.databaseAdmissionCursor = createSqliteDatabaseAdmissionCursor();
    }
    runtime.handles.delete(id);
    runtime.refreshReference();
    if (handle) {
      handle.abandonResource();
    } else {
      taskPorts?.host.close();
      resourceConnection?.dispose();
    }
    taskPorts?.worker.close();
    throw error;
  }
  runtime.refreshReference();
  return handle;
}
