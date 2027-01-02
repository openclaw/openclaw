import type { Transferable, WorkerOptions } from "node:worker_threads";
import type { RetainedOperation, RetainedOutcome } from "./retained-operation.js";
import type { RetainedNativeWorker, WorkerLifecycle } from "./worker-lifecycle.js";
import type { WorkerComputePermit } from "./worker-task-capacity.js";
import type { WorkerRetirementReason, WorkerTaskObservation } from "./worker-task-host.js";
import type { WorkerNativeSectionState } from "./worker-task-native-sections.js";

export type WorkerTaskPoolOptions<Output> = {
  workerUrl: URL;
  workerOptions?: Omit<WorkerOptions, "eval">;
  prepareWorker?: () => {
    options: Omit<WorkerOptions, "eval">;
    temporaryDirectory?: string;
    releaseResources?: () => Promise<void>;
  };
  maxWorkers?: number;
  sharedCompute?: boolean;
  maxPendingTasks?: number;
  maxPendingBytes?: number;
  idleTimeoutMs?: number;
  burstIdleTimeoutMs?: number;
  restartOnError?: boolean;
  validateResult?: (value: Output) => void;
  onWorkerRetiring?: (workerId: number, reason: WorkerRetirementReason) => void;
  onRetirementFailure?: (error: unknown) => void | Promise<void>;
  onRotationComplete?: () => void;
};

export type WorkerTaskPoolOwnerOptions = {
  retainedTransport?: true;
  retainOneIdleWorker?: true;
  stalledTasks?: { afterMs: number; extraWorkers: number };
  decodeResourceError?: (error: unknown) => Error;
};

export type WorkerTaskResponse = {
  input: unknown;
  transferList?: readonly Transferable[];
  timeoutMs?: number;
  onConsumed?: () => void;
};

type WorkerTaskRequestContext = {
  signal: AbortSignal;
  yieldSignal: AbortSignal;
};

export type WorkerTaskInput<Input> = Input | (() => Input | Promise<Input>);

export type WorkerTaskOptions<Input> = {
  affinityKey?: string;
  waitForCapacity?: false;
  inputBytes?: number;
  timeoutMs?: number;
  hostTimeout?: "owner";
  signal?: AbortSignal;
  pointRead?: true;
  transferList?: (input: Input) => readonly Transferable[];
  onRequest?: (value: unknown, context: WorkerTaskRequestContext) => Promise<WorkerTaskResponse>;
  onNotification?: (value: unknown) => void;
  onInputConsumed?: () => void;
  onExecutionSettled?: (settlement: { retired: boolean }) => void;
};

export type OwnedWorkerTaskOptions<Input> = Omit<WorkerTaskOptions<Input>, "onRequest"> & {
  timeoutFrom?: "dispatch";
  diagnosticOperation?: string;
  progressSignal?: Int32Array<SharedArrayBuffer>;
} & (
    | { onRequest?: WorkerTaskOptions<Input>["onRequest"]; onRequestSync?: never }
    | {
        onRequest?: never;
        onRequestSync?: (value: unknown, context: WorkerTaskRequestContext) => WorkerTaskResponse;
      }
  );

export type OwnedWorkerTask<Output> = {
  result: Promise<Output>;
  close(options?: { retire?: true }): Promise<void>;
};

export type RetainedWorkerTask<Output> = RetainedOperation<Output> & {
  release(options?: { retire?: true }): RetainedOperation<void>;
};

export type Task<Input, Output> = Omit<PromiseWithResolvers<Output>, "resolve"> & {
  resolve(value: Output): void;
  read(): RetainedOutcome<Output>;
  id: number;
  runInContext: <T>(operation: () => T) => T;
  controller?: AbortController;
  exchange?: {
    id: number;
    name: string;
    pressure: AbortController;
    onConsumed?: () => void;
    sent: boolean;
  };
  inputConsumed: boolean;
  progressNotified: boolean;
  executionNotified: boolean;
  exchangeSequence: number;
  input?: WorkerTaskInput<Input>;
  options: OwnedWorkerTaskOptions<Input>;
  timer?: NodeJS.Timeout;
  deadline?: number;
  abort: () => void;
  done: boolean;
  slot?: Slot<Input, Output>;
  admitted: boolean;
  preparation?: PromiseWithResolvers<void>;
  owner?: {
    closed: boolean;
    retire: boolean;
    closing?: RetainedOperation<void>;
    complete?: () => void;
    onCloseError?: (error: unknown) => void;
  };
  inputBytes: number;
  computePermit?: WorkerComputePermit;
  enqueuedAt: number;
  observation?: WorkerTaskObservation;
  diagnosticLabel?: string;
  startedAt?: number;
  preparedAt?: number;
  transferMs: number;
  hostWaitMs: number;
  hostWaitStartedAt?: number;
  memoryWaitStartedAt?: number;
};
export type Slot<Input, Output> = {
  affinityKey?: string;
  nativeSections: WorkerNativeSectionState;
  worker?: WorkerLifecycle;
  native?: RetainedNativeWorker;
  ready?: boolean;
  creating?: boolean;
  releaseResources?: () => Promise<void>;
  task?: Task<Input, Output>;
  occupiedSince?: number;
  idleTimer?: NodeJS.Timeout;
  idleSince?: number;
  retiring?: RetainedOperation<void>;
  retired?: true;
  retirementFailed?: boolean;
  completions?: Array<() => void>;
};

export type WorkerTaskPoolDispatch = {
  close(error: Error): Promise<void>;
  getSnapshot(): {
    maxWorkers: number;
    workers: number;
    workersCreated: number;
    activeTasks: number;
    pendingTasks: number;
  };
};
