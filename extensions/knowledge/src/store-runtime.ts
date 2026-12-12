import type { Worker } from "node:worker_threads";
import type { VaultAccess } from "./access.js";
import type { StoreConfig } from "./real-vault.js";
import { KnowledgeRestartError } from "./restart-error.js";
import { StorageClient } from "./storage-client.js";
import type { StorageOperations } from "./storage-host.js";

type RecallOperation =
  | "memoryCandidates"
  | "memoryIndex"
  | "gateIndex"
  | "gateCandidates"
  | "search";
type RecallInput<Op extends RecallOperation> = Parameters<StorageOperations[Op]>[2];

const retired = () =>
  new KnowledgeRestartError(
    "runtime-retired",
    "Knowledge store runtime was retired; retry the original request.",
  );

/** Everything one physical store owns at runtime: its storage worker, its
 * serialized lane and its live-state watcher. Every agent using the store
 * shares this one runtime, so the store has one writer and one publication
 * coordinator (spec §5.3). */
export class StoreRuntime {
  readonly client: StorageClient;
  private pending: Promise<void> = Promise.resolve();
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

  /** Run one operation in this store's lane. RealVault fences each operation's
   * manifest/checkpoint snapshot, and a sibling publication advances it, so
   * reads share the lane with writes. `check` runs when the operation starts,
   * so queued work fails once its authority or assignment is gone. */
  enqueue<T>(check: () => void, operation: () => Promise<T>): Promise<T> {
    if (this.retiredAt) {
      return Promise.reject(retired());
    }
    const result = this.pending.then(() => {
      if (this.retiredAt) {
        throw retired();
      }
      check();
      return operation();
    });
    // A rejected operation must not poison subsequent reads, writes or recovery.
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async recallRead<Op extends RecallOperation>(
    op: Op,
    access: VaultAccess,
    ...input: RecallInput<Op> extends undefined ? [] : [RecallInput<Op>]
  ) {
    access.assertCurrent();
    const result = await this.client.call(
      op,
      {
        agentId: access.agentId,
        scope: access.scope,
        assertCurrent: () => {
          if (this.retired) {
            throw retired();
          }
        },
      },
      ...input,
    );
    if (this.retired) {
      throw retired();
    }
    access.assertCurrent();
    return result;
  }
  /** Settles once every operation queued so far has finished or failed. */
  drain(): Promise<void> {
    return this.pending;
  }

  /** Stop accepting work, let queued work settle, then release the worker.
   * Resolves once the worker has exited. */
  retire(): Promise<void> {
    this.retiredAt ??= this.pending.then(() => this.client.close());
    return this.retiredAt;
  }
}
