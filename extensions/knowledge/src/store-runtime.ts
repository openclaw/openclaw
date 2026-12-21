import { AsyncLocalStorage } from "node:async_hooks";
import type { Worker } from "node:worker_threads";
import { createDeferred, runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import type { StoreConfig } from "./real-vault.js";
import { KnowledgeRestartError } from "./restart-error.js";
import { StorageClient } from "./storage-client.js";

const retired = () =>
  new KnowledgeRestartError(
    "runtime-retired",
    "Knowledge store runtime was retired; retry the original request.",
  );

type LaneEntry = {
  start: () => Promise<void>;
  settled: Promise<unknown>;
};
type LaneOptions = { signal?: AbortSignal; background?: boolean };
type ReadOptions = { signal?: AbortSignal; finishInFlight?: boolean };
type ReadWaiter = {
  check: () => void;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};
type QueuedRead = {
  waiters: Set<ReadWaiter>;
  controller: AbortController;
  started: boolean;
};

export class StoreRuntime {
  readonly client: StorageClient;
  private readonly reads = new Map<string, QueuedRead>();
  private readonly interactive = new Set<LaneEntry>();
  private readonly background = new Set<LaneEntry>();
  private active?: LaneEntry;
  private retiredAt?: Promise<void>;
  constructor(
    readonly config: StoreConfig,
    changed?: () => void,
    takePrepared?: () => Worker | undefined,
  ) {
    this.client = new StorageClient(config, changed, takePrepared);
  }
  get vaultId() {
    return this.config.vaultId;
  }
  get retired() {
    return this.retiredAt !== undefined;
  }

  enqueue<T>(check: () => void, operation: () => Promise<T>, options?: LaneOptions): Promise<T> {
    if (!options?.background) {
      this.reads.clear();
    }
    return this.schedule(check, operation, options);
  }

  private async schedule<T>(
    check: () => void,
    operation: () => Promise<T>,
    { signal, background }: LaneOptions = {},
  ): Promise<T> {
    if (this.retiredAt) {
      throw retired();
    }
    signal?.throwIfAborted();
    const queue = background ? this.background : this.interactive;
    const context = AsyncLocalStorage.snapshot();
    const { promise, resolve, reject } = createDeferred<T>();
    const entry: LaneEntry = {
      settled: promise,
      start: async () => {
        signal?.removeEventListener("abort", abort);
        try {
          const result = await context(async () => {
            if (this.retiredAt) {
              throw retired();
            }
            signal?.throwIfAborted();
            check();
            return await operation();
          });
          resolve(result);
        } catch (error) {
          reject(error);
        }
      },
    };
    const abort = () => {
      if (queue.delete(entry)) {
        reject(signal?.reason);
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    queue.add(entry);
    queueMicrotask(() => this.advance());
    return promise;
  }

  read<T>(
    key: string,
    check: () => void,
    operation: (checkWaiters: () => void, seal?: () => void) => Promise<T>,
    options?: ReadOptions,
  ): Promise<T>;
  async read(
    key: string,
    check: () => void,
    operation: (checkWaiters: () => void, seal?: () => void) => Promise<unknown>,
    { signal, finishInFlight }: ReadOptions = {},
  ): Promise<unknown> {
    signal?.throwIfAborted();
    check();
    let read = this.reads.get(key);
    if (!read || read.controller.signal.aborted) {
      const waiters = new Set<ReadWaiter>();
      const controller = new AbortController();
      const pending = { waiters, controller, started: false };
      const unlist = () => {
        if (this.reads.get(key)?.controller === controller) {
          this.reads.delete(key);
        }
      };
      const checkWaiters = () => {
        for (const waiter of waiters) {
          try {
            waiter.check();
            return;
          } catch (error) {
            waiter.reject(error);
          }
        }
        controller.signal.throwIfAborted();
      };
      const settle = (complete: (waiter: ReadWaiter) => void) => {
        unlist();
        for (const waiter of waiters) {
          try {
            waiter.check();
            complete(waiter);
          } catch (error) {
            waiter.reject(error);
          }
        }
      };
      const start = () =>
        this.schedule(
          checkWaiters,
          () => {
            pending.started = true;
            return operation(checkWaiters, finishInFlight ? undefined : unlist);
          },
          { signal: controller.signal },
        ).then(
          (value) => settle((waiter) => waiter.resolve(value)),
          (error: unknown) => settle((waiter) => waiter.reject(error)),
        );
      if (finishInFlight) {
        void runInDetachedAsyncContext(start);
      } else {
        void start();
      }
      read = pending;
      this.reads.set(key, read);
    }
    const pending = read;
    const { waiters, controller } = pending;
    const current = AsyncLocalStorage.snapshot();
    const { promise, resolve, reject } = createDeferred<unknown>();
    const leave = (finish = false) => {
      signal?.removeEventListener("abort", abort);
      waiters.delete(waiter);
      if (!waiters.size && !finish) {
        controller.abort(new Error("Knowledge read has no active callers."));
      }
    };
    const waiter = {
      check: () => current(check),
      resolve: (value: unknown) => {
        leave();
        resolve(value);
      },
      reject: (error: unknown) => {
        leave();
        reject(error);
      },
    };
    const abort = () => {
      leave(finishInFlight && pending.started);
      reject(signal?.reason);
    };
    waiters.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    return promise;
  }

  private advance(): void {
    if (this.active) {
      return;
    }
    const queue = this.interactive.size ? this.interactive : this.background;
    const entry = queue.values().next().value;
    if (!entry) {
      return;
    }
    queue.delete(entry);
    this.active = entry;
    void entry.start().then(() => {
      this.active = undefined;
      this.advance();
    });
  }

  async drain(): Promise<void> {
    await Promise.allSettled([
      this.active?.settled,
      ...Array.from(this.interactive, (entry) => entry.settled),
      ...Array.from(this.background, (entry) => entry.settled),
    ]);
  }

  retire(): Promise<void> {
    this.retiredAt ??= this.drain().then(() => this.client.close());
    return this.retiredAt;
  }
}
