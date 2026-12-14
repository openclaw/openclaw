import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { createDeferredCore } from "./deferred.js";
import { runInDetachedAsyncContext } from "./detached-async-context.js";

const asyncLocalStorage =
  typeof process === "undefined"
    ? undefined
    : process.getBuiltinModule("node:async_hooks").AsyncLocalStorage;

type BoundedSerialQueueAdmission<T> =
  | { accepted: true; completion: Promise<T> }
  | { accepted: false; reason: "capacity" | "overflow" | "sealed" };

type BoundedSerialQueueTask = {
  sequence: number;
  weight: number;
  run: () => unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export class BoundedSerialQueue {
  private readonly pending: BoundedSerialQueueTask[] = [];
  private pendingWeight = 0;
  private active = false;
  private sealed = false;
  private overflowed = false;
  private acceptedSequence = 0;
  private firstFailure?: { sequence: number; error: unknown };
  private settledPrefix: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      maxPendingCount: number;
      maxPendingWeight: number;
    },
  ) {
    if (!Number.isSafeInteger(options.maxPendingCount) || options.maxPendingCount < 0) {
      throw new Error("maxPendingCount must be a non-negative safe integer");
    }
    if (!Number.isFinite(options.maxPendingWeight) || options.maxPendingWeight < 0) {
      throw new Error("maxPendingWeight must be a non-negative finite number");
    }
  }

  get isIdle(): boolean {
    return !this.active && this.pending.length === 0;
  }

  get didOverflow(): boolean {
    return this.overflowed;
  }

  enqueue<T>(
    run: () => T | Promise<T>,
    options: { weight?: number; sealOnOverflow?: boolean } = {},
  ): BoundedSerialQueueAdmission<T> {
    if (this.sealed) {
      return { accepted: false, reason: "sealed" };
    }
    const weight = options.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error("queue task weight must be a non-negative finite number");
    }
    if (
      this.active &&
      (this.pending.length >= this.options.maxPendingCount ||
        this.pendingWeight + weight > this.options.maxPendingWeight)
    ) {
      if (options.sealOnOverflow === false) {
        return { accepted: false, reason: "capacity" };
      }
      this.sealed = true;
      this.overflowed = true;
      return { accepted: false, reason: "overflow" };
    }

    const { promise: completion, resolve, reject } = createDeferredCore<T>();
    const task: BoundedSerialQueueTask = {
      sequence: ++this.acceptedSequence,
      weight,
      run: asyncLocalStorage ? asyncLocalStorage.bind(run) : run,
      resolve: (value) => resolve(value as T),
      reject,
    };
    this.settledPrefix = completion.then(
      () => undefined,
      () => undefined,
    );
    if (this.active) {
      this.pending.push(task);
      this.pendingWeight += weight;
    } else {
      this.active = true;
      runInDetachedAsyncContext(() => void this.runTask(task));
    }
    return { accepted: true, completion };
  }

  seal(): void {
    this.sealed = true;
  }

  flush(options: { requireSuccess?: boolean } = {}): Promise<void> {
    const prefix = this.settledPrefix;
    const sequence = this.acceptedSequence;
    if (options.requireSuccess !== true) {
      return prefix;
    }
    return prefix.then(() => {
      if (this.firstFailure && this.firstFailure.sequence <= sequence) {
        throw this.firstFailure.error;
      }
    });
  }

  private async runTask(task: BoundedSerialQueueTask): Promise<void> {
    try {
      task.resolve(await task.run());
    } catch (error) {
      if (!this.firstFailure) {
        materializeErrorStack(error);
        this.firstFailure = { sequence: task.sequence, error };
      }
      task.reject(error);
    } finally {
      const next = this.pending.shift();
      if (next) {
        this.pendingWeight -= next.weight;
        queueMicrotask(() => void this.runTask(next));
      } else {
        this.active = false;
      }
    }
  }
}
