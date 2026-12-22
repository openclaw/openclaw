import { AsyncLocalStorage } from "node:async_hooks";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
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
export class StoreRuntime {
  readonly client: StorageClient;
  private readonly interactive = new Set<LaneEntry>();
  private readonly background = new Set<LaneEntry>();
  private active?: LaneEntry;
  private retiredAt?: Promise<void>;
  constructor(
    readonly config: StoreConfig,
    changed?: () => void,
  ) {
    this.client = new StorageClient(config, changed);
  }
  get vaultId() {
    return this.config.vaultId;
  }
  get retired() {
    return this.retiredAt !== undefined;
  }

  enqueue<T>(check: () => void, operation: () => Promise<T>, options?: LaneOptions): Promise<T> {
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
