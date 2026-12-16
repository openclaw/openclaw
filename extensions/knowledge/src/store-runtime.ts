import { AsyncLocalStorage } from "node:async_hooks";
import type { Worker } from "node:worker_threads";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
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
type ReadWaiter = { check: () => void; reject: (reason: unknown) => void };
type QueuedRead = {
  waiters: Set<ReadWaiter>;
  controller: AbortController;
  result: Promise<unknown>;
};

export class StoreRuntime {
  readonly client: StorageClient;
  private readonly reads = new Map<string, QueuedRead>();
  private readonly interactive = new Set<LaneEntry>();
  private readonly background = new Set<LaneEntry>();
  private active?: LaneEntry;
  private retiredAt?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private idleClose?: Promise<void>;
  constructor(
    readonly config: StoreConfig,
    private readonly changed?: () => void,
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
    clearTimeout(this.idleTimer);
    const queue = background ? this.background : this.interactive;
    const context = AsyncLocalStorage.snapshot();
    const { promise, resolve, reject } = createDeferred<T>();
    const entry: LaneEntry = {
      settled: promise,
      start: async () => {
        signal?.removeEventListener("abort", abort);
        try {
          const result = await context(async () => {
            await this.idleClose;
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
    operation: (checkWaiters: () => void, seal: () => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  async read(
    key: string,
    check: () => void,
    operation: (checkWaiters: () => void, seal: () => void) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    check();
    let read = this.reads.get(key);
    if (!read || read.controller.signal.aborted) {
      const waiters = new Set<ReadWaiter>();
      const controller = new AbortController();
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
      const result = this.schedule(checkWaiters, () => operation(checkWaiters, unlist), {
        signal: controller.signal,
      }).finally(unlist);
      read = { waiters, controller, result };
      this.reads.set(key, read);
    }
    const { waiters, controller, result } = read;
    const current = AsyncLocalStorage.snapshot();
    const { promise, resolve, reject } = createDeferred<unknown>();
    const leave = () => {
      signal?.removeEventListener("abort", abort);
      waiters.delete(waiter);
      if (!waiters.size) {
        controller.abort(new Error("Knowledge read has no active callers."));
      }
    };
    const waiter = {
      check: () => current(check),
      reject: (error: unknown) => {
        leave();
        reject(error);
      },
    };
    const abort = () => waiter.reject(signal?.reason);
    waiters.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    void result.then(
      (value) => {
        try {
          waiter.check();
          leave();
          resolve(value);
        } catch (error) {
          waiter.reject(error);
        }
      },
      (error: unknown) => {
        try {
          waiter.check();
          waiter.reject(error);
        } catch (revoked) {
          waiter.reject(revoked);
        }
      },
    );
    return promise;
  }

  private advance(): void {
    if (this.active) {
      return;
    }
    const queue = this.interactive.size ? this.interactive : this.background;
    const entry = queue.values().next().value;
    if (!entry) {
      clearTimeout(this.idleTimer);
      if (!this.retiredAt && getResourceProfile() === "lean" && !this.changed) {
        this.idleTimer = setTimeout(() => {
          const close = this.client.close();
          this.idleClose = close;
          void close.then(
            () => {
              if (this.idleClose === close) {
                this.idleClose = undefined;
              }
            },
            () => {},
          );
        }, 60_000).unref();
      }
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
    await this.idleClose;
  }

  retire(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.retiredAt ??= this.drain().then(() => this.client.close());
    return this.retiredAt;
  }
}
