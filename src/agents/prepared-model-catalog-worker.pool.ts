import type { MessagePort } from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { resolveStateDir } from "../config/state-dir.js";
import {
  getDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { createDirectoryWatchChannel } from "../infra/directory-watch-host.js";
import { hasErrnoCode, isErrno } from "../infra/errno.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import {
  captureRetainedNativeWorkerSource,
  type RetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import { resolveWorkerPoolSize } from "../infra/worker-pool-sizing.js";
import { WorkerTaskPool, WorkerTaskError } from "../infra/worker-task-pool.js";
import type { WorkerTaskInput, WorkerTaskOptions } from "../infra/worker-task-pool.types.js";
import { runOutsideRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import { createPluginCaptureOwner } from "../plugins/plugin-capture-native-resource.client.js";
import type { PluginCaptureResourceRoot } from "../plugins/plugin-capture-native-resource.types.js";
import { isPluginSourceAcquisitionError } from "../plugins/plugin-instance-error.js";
import { createPluginSourceAdmissionPublisher } from "../plugins/plugin-source-admission-store.js";
import type {
  PreparedModelCatalogWorkerTask,
  PreparedModelWorkerResult,
} from "./prepared-model-catalog-worker.types.js";

type CatalogTask = PreparedModelCatalogWorkerTask | "retire";
type CatalogResult = PreparedModelWorkerResult | "retired";

export type PreparedModelCatalogWorkerData = {
  databaseEngineSelection?: DatabaseEngineSelection;
  directoryWatchPort?: MessagePort;
  sourceCaptureDirectory: string;
  sourceCaptureManagedRoot?: string;
};

export const GATEWAY_CATALOG_WORKERS = resolveWorkerPoolSize("singleton");
const CATALOG_WORKER_RETIREMENT_TIMEOUT_MS = 3_000;
const CATALOG_WORKER_HEAP_LIMITS = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32 };

function isBrokerEndpointRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || !hasErrnoCode(error, "ERR_SPAWN_BROKER_UNAVAILABLE")) {
    return false;
  }
  const cause = error.cause;
  if (!isErrno(cause)) {
    return false;
  }
  if (cause.syscall === "mkdir") {
    return (
      cause.code === "ENOENT" ||
      cause.code === "EACCES" ||
      cause.code === "EPERM" ||
      cause.code === "EROFS"
    );
  }
  return cause.syscall === "listen" && (cause.code === "EPERM" || cause.code === "EACCES");
}

export class CatalogWorkerTaskPool extends WorkerTaskPool<CatalogTask, CatalogResult> {
  readonly publishSourceAdmission: ReturnType<typeof createPluginSourceAdmissionPublisher>;
  private retiringReason?: Error;
  private retirement?: Promise<void>;
  private captures?: Awaited<ReturnType<typeof createPluginCaptureOwner>>;
  private preparingRoot?: Promise<void>;
  private releasingRoot?: Promise<void>;
  private sourceCapture!: PluginCaptureResourceRoot;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    validateResult: (result: PreparedModelWorkerResult) => void,
    assertCurrent?: () => void,
    private readonly onClose?: (error?: Error) => void,
  ) {
    super({
      workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.preparedModelCatalog),
      workerOptions: { resourceLimits: CATALOG_WORKER_HEAP_LIMITS },
      workerClass: "singleton",
      idleTimeoutMs: 0,
      restartOnError: false,
      prepareWorker: () => {
        if (this.retiringReason) {
          throw this.retiringReason;
        }
        assertCurrent?.();
        const capture = this.sourceCapture;
        const watch = createDirectoryWatchChannel();
        return {
          releaseResources: () => {
            watch.close();
            return this.releaseRoot();
          },
          options: {
            workerData: {
              databaseEngineSelection: getDatabaseEngineSelection(),
              directoryWatchPort: watch.port,
              sourceCaptureDirectory: capture.directory,
              sourceCaptureManagedRoot: capture.managedRoot,
            } satisfies PreparedModelCatalogWorkerData,
            transferList: [watch.port],
            env,
          },
        };
      },
      validateResult: (result) => {
        if (result !== "retired") {
          validateResult(result);
        }
      },
    });
    this.publishSourceAdmission = createPluginSourceAdmissionPublisher({ env });
  }

  override async run(
    input: WorkerTaskInput<PreparedModelCatalogWorkerTask>,
    options: WorkerTaskOptions<CatalogTask>,
  ): Promise<PreparedModelWorkerResult> {
    if (this.retiringReason) {
      throw this.retiringReason;
    }
    const result = await super.run(async () => {
      await (this.preparingRoot ??= runOutsideRemoteModelCatalogSnapshot(async () => {
        let source: RetainedNativeWorkerSource | undefined;
        try {
          source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
          this.captures ??= await createPluginCaptureOwner(source, {
            native() {
              throw new Error("Catalog execution owns its native captures locally");
            },
          });
          this.sourceCapture = await this.captures.createSource(
            0,
            { stateDir: resolveStateDir(this.env), placement: "state" },
            "openclaw-model-catalog-",
          );
        } catch (error) {
          if (source && !this.captures && isBrokerEndpointRefusal(error)) {
            try {
              await source.retireIdleBroker();
            } catch (cleanupError) {
              throw new AggregateError(
                [error, cleanupError],
                "Catalog broker startup and retirement failed",
                { cause: cleanupError },
              );
            } finally {
              this.preparingRoot = undefined;
            }
            throw error;
          }
          if (isPluginSourceAcquisitionError(error)) {
            this.preparingRoot = undefined;
            throw error;
          }
          const failure = toErrorObject(error, "Catalog capture preparation failed");
          void this.close(failure).catch(() => undefined);
          throw failure;
        }
      }));
      if (this.retiringReason || this.isClosed) {
        throw this.retiringReason ?? new WorkerTaskError("worker task pool closed", "unavailable");
      }
      return typeof input === "function" ? input() : input;
    }, options);
    if (result === "retired") {
      throw new Error("Unexpected retirement receipt for a catalog request");
    }
    return result;
  }

  retire(reason: Error): Promise<void> {
    if (this.isClosed || this.getSnapshot().workers === 0) {
      return this.close(reason);
    }
    this.retiringReason ??= reason;
    return (this.retirement ??= this.drainAndClose(reason));
  }

  private async drainAndClose(reason: Error): Promise<void> {
    const deadline = AbortSignal.timeout(CATALOG_WORKER_RETIREMENT_TIMEOUT_MS);
    try {
      const receipt = await super.run("retire", { signal: deadline });
      if (receipt !== "retired") {
        throw new Error("Missing catalog worker retirement receipt");
      }
    } catch (error) {
      if (!deadline.aborted && !this.isClosed) {
        process.emitWarning(`Catalog worker child cleanup failed: ${String(error)}`);
      }
    } finally {
      await this.close(reason);
    }
  }

  private releaseRoot(): Promise<void> {
    return (this.releasingRoot ??= (async () => {
      await this.captures?.releaseSource(0);
    })());
  }

  override close(error?: Error): Promise<void> {
    const first = !this.isClosed;
    const closed = super.close(error);
    if (first) {
      this.onClose?.(error);
    }
    return closed.then(async () => {
      await this.releaseRoot();
      await this.captures?.close();
    });
  }
}
