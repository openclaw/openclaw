import type { Transferable, WorkerOptions } from "node:worker_threads";
import type { RetainedOperation } from "./retained-operation.js";
import type { WorkerLifecycle, RetainedNativeWorker } from "./worker-lifecycle.js";
import type { WorkerComputeCapacity } from "./worker-task-capacity.js";
import type {
  WorkerTaskPoolOptions,
  WorkerTaskPoolOwnerOptions,
} from "./worker-task-pool.types.js";

export type WorkerRetirementReason =
  | "idle_timeout"
  | "memory_pressure"
  | "closed"
  | "eviction"
  | "idle-expiry"
  | "dispose"
  | "shutdown"
  | "crash"
  | "gc-thrash"
  | "gc-storm"
  | "rotation"
  | "cancelled"
  | "failure"
  | "exit";

export type ResourceOwningPool = {
  startCloseResources(key?: string): RetainedOperation<void>;
  getAdmissionSnapshot(): { tasks: number; inputBytes: number };
};

export type WorkerTaskObservation = { started(): void; completed(): void };

export type WorkerPoolMemoryBudget = {
  readonly floor: number;
  isCurrent(): boolean;
  admitGrowth(): boolean;
  releaseGrowth(count: number): void;
  reservePointReadFloor(): void;
  waitStarted(): void;
  waitFinished(elapsedMs: number): void;
};

export type WorkerTaskHost = {
  maxWorkers?: number;
  createMemoryBudget?(
    pool: object,
    url: URL,
    maxWorkers: number,
  ): WorkerPoolMemoryBudget | undefined;
  requiresReady?: true;
  isSharedWorker?(worker: WorkerLifecycle): boolean;
  sharedReader?(worker: WorkerLifecycle): RetainedNativeWorker | undefined;
  stoppedByCoTenant?(worker: WorkerLifecycle): boolean;
  createWorker(
    url: URL,
    options: Omit<WorkerOptions, "eval">,
  ): { worker: WorkerLifecycle; native?: RetainedNativeWorker };
  serviceNativeWorkers(workers: readonly RetainedNativeWorker[]): void;
  prepareResources(): Promise<unknown>;
  releaseTemporaryDirectory(directory: string): Promise<void>;
  captureTaskContext(worker: WorkerLifecycle): unknown;
  taskContextTransferList?(context: unknown): readonly Transferable[];
  createTaskObserver?(url: URL): (operation?: string) => WorkerTaskObservation;
  describeTask?(url: URL, input: unknown, operation?: string): string;
  receiveMessage(worker: WorkerLifecycle, message: unknown): boolean;
  observeResourceReply?(this: void): void;
  captureWorkerStartObserver?(url: URL): (() => void) | undefined;
  workerStarted(
    worker: WorkerLifecycle,
    pool: object,
    maxWorkers: number,
    options: Pick<WorkerTaskPoolOptions<unknown>, "idleTimeoutMs" | "burstIdleTimeoutMs">,
    owner: Pick<WorkerTaskPoolOwnerOptions, "retainOneIdleWorker" | "stalledTasks">,
  ): void;
  workerRetiring(worker: WorkerLifecycle, reason: WorkerRetirementReason): void;
  workerStopped?(worker: WorkerLifecycle): void | Promise<void>;
  flushWorkerDiagnostics?(
    worker: WorkerLifecycle,
    reason: WorkerRetirementReason,
  ): RetainedOperation<void> | undefined;
  computeCapacity: WorkerComputeCapacity;
  pools: {
    register<T extends ResourceOwningPool>(pool: T, url: URL): T;
    close(
      pool: ResourceOwningPool,
      closures: readonly Promise<void>[],
      finish: () => Promise<void>,
    ): Promise<void>;
  };
};

export function serviceNativeWorkerPass(
  host: Pick<WorkerTaskHost, "serviceNativeWorkers">,
  slots: Iterable<{ native?: RetainedNativeWorker }>,
): void {
  const workers: RetainedNativeWorker[] = [];
  for (const slot of slots) {
    if (slot.native) {
      workers.push(slot.native);
    }
  }
  host.serviceNativeWorkers(workers);
}
