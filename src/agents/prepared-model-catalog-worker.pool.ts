/** Builds model-catalog worker pools that report their first close to the pool owner. */
import type { MessagePort } from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { resolveStateDir } from "../config/state-dir.js";
import {
  getDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { createDirectoryWatchChannel } from "../infra/directory-watch-host.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { captureRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { resolveWorkerPoolSize } from "../infra/worker-pool-sizing.js";
import { WorkerTaskPool, WorkerTaskError } from "../infra/worker-task-pool.js";
import type { WorkerTaskInput, WorkerTaskOptions } from "../infra/worker-task-pool.types.js";
import { createPluginCaptureOwner } from "../plugins/plugin-capture-native-resource.client.js";
import type { PluginCaptureResourceRoot } from "../plugins/plugin-capture-native-resource.types.js";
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
// Leave room for source loaders and overlapping generations without inheriting the host heap budget.
const CATALOG_WORKER_HEAP_LIMITS = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32 };

/**
 * Without crash restart, the pool closes itself when its worker fails, exits or times out, even
 * while no task is waiting. It reports its first close so the owner can tell that from its own.
 */
export class CatalogWorkerTaskPool extends WorkerTaskPool<CatalogTask, CatalogResult> {
  readonly publishSourceAdmission: ReturnType<typeof createPluginSourceAdmissionPublisher>;
  private retiringReason?: Error;
  private retirement?: Promise<void>;
  private captures?: Awaited<ReturnType<typeof createPluginCaptureOwner>>;
  private preparingRoot?: Promise<void>;
  private releasingRoot?: Promise<void>;
  // The pool's input factory settles before prepareWorker consumes this owned root.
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
      // Only the inventory owner can replace captured code; idle retirement or crash restart
      // would import a different source generation into an existing publication.
      idleTimeoutMs: 0,
      restartOnError: false,
      prepareWorker: () => {
        // Losing the live slot must never start another worker to run its predecessor's drain.
        if (this.retiringReason) {
          throw this.retiringReason;
        }
        assertCurrent?.();
        const capture = this.sourceCapture;
        const watch = createDirectoryWatchChannel();
        return {
          releaseResources: () => {
            // Bun does not always notify the peer port when the worker is terminated.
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
            // Establish state/config before imported modules observe process.env.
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
    // Cached artifacts can publish on later tasks, but never under a replacement store owner.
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
      await (this.preparingRoot ??= (async () => {
        this.captures = await createPluginCaptureOwner(
          captureRetainedNativeWorkerSource({ runtimeGeneration: undefined }),
          {
            native() {
              throw new Error("Catalog execution owns its native captures locally");
            },
          },
        );
        this.sourceCapture = await this.captures.createSource(
          0,
          { stateDir: resolveStateDir(this.env), placement: "state" },
          "openclaw-model-catalog-",
        );
      })().catch((error: unknown) => {
        const failure = toErrorObject(error, "Catalog capture preparation failed");
        // Closing joins this input preparation; report construction failure without self-await.
        void this.close(failure).catch(() => undefined);
        throw failure;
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
    // A hung discovery may hold the serial slot. Its pool still owns the unconditional native stop.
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
