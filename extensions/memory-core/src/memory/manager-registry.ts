import type { AcquireConfiguredProviderLocalService } from "openclaw/plugin-sdk/embedding-providers";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import type {
  MemoryEmbeddingProviderAdapter,
  MemoryEmbeddingProviderCreateResult,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createSubsystemLogger,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { MemoryEmbeddingProbeResult } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { resolveMemoryCoreLocalServiceHostIdentity } from "./embedding-local-service.js";
import {
  MemoryManagerReloadError,
  type MemoryManagerLifecycle,
  type MemoryReloadState,
} from "./lifecycle.js";

const log = createSubsystemLogger("memory");

export type MemoryIndexManagerPurpose = "default" | "status" | "cli" | "maintenance";

export function normalizeMemoryIndexManagerPurpose(
  purpose: MemoryIndexManagerPurpose | undefined,
): MemoryIndexManagerPurpose {
  return purpose === "status" || purpose === "cli" || purpose === "maintenance"
    ? purpose
    : "default";
}

type ClosableMemoryManager = {
  close(): Promise<void>;
  watcherStartupPending?: boolean;
  watcherStartupSettled?: Promise<void>;
};

type PreparedMemoryManager<T extends ClosableMemoryManager> = {
  key: string;
  create: () => Promise<T> | T;
  reuse: (manager: T) => boolean;
};

type MemoryManagerRegistryCallbacks<T extends ClosableMemoryManager> = {
  prepare: () => Promise<PreparedMemoryManager<T> | null> | PreparedMemoryManager<T> | null;
  acquireTimeoutMs?: number;
  acquireSignal?: AbortSignal;
  acquireTimeoutError?: (watcherStartupPending: boolean) => Error;
};

export function resolveMemoryIndexManagerCacheKey(params: {
  agentId: string;
  workspaceDir: string;
  settings: ResolvedMemorySearchConfig;
  providerRequirement: unknown;
  purpose: MemoryIndexManagerPurpose;
  acquireLocalService?: AcquireConfiguredProviderLocalService;
}): string {
  return [
    params.agentId,
    params.workspaceDir,
    JSON.stringify(params.settings),
    JSON.stringify(params.providerRequirement),
    resolveMemoryCoreLocalServiceHostIdentity(params.acquireLocalService),
    params.purpose,
  ].join(":");
}

export type MemoryEmbeddingProbeCacheEntry = {
  result: MemoryEmbeddingProbeResult;
  adapters: readonly MemoryEmbeddingProviderAdapter[];
  checkedAtMs: number;
  expireAtMs: number;
};

type ProviderFactory = () => Promise<MemoryEmbeddingProviderCreateResult>;
export type MemoryManagerProviderFactory = (
  adapter: MemoryEmbeddingProviderAdapter,
  create: ProviderFactory,
) => Promise<MemoryEmbeddingProviderCreateResult>;

type ManagerOwnership = {
  key: string;
  adapters: Set<MemoryEmbeddingProviderAdapter>;
  retiring: boolean;
};

type ScopeQueueEntry = {
  task: () => Promise<unknown>;
  resolve: (value: never) => void;
  reject: (error: unknown) => void;
  started: boolean;
  removed: boolean;
};

type ScopeQueue = {
  entries: ScopeQueueEntry[];
  running: boolean;
  drain: Promise<void>;
  resolveDrain: () => void;
};

export class MemoryManagerRegistry<T extends ClosableMemoryManager> {
  readonly embeddingProbeCache = new Map<string, MemoryEmbeddingProbeCacheEntry>();
  private readonly cache = new Map<string, T>();
  private readonly scopeOperations = new Map<string, Promise<void>>();
  private readonly scopeQueues = new Map<string, ScopeQueue>();
  private readonly scopeOperationCounts = new Map<string, number>();
  private closePromise: Promise<void> | null = null;
  private readonly managers = new Map<T, ManagerOwnership>();
  private readonly acquisitionWaiters = new Set<() => void>();
  private readonly settlementSubscribed = new WeakSet<T>();
  private readonly pendingAdmissions = new Map<
    Promise<void>,
    Set<{ entry: ScopeQueueEntry; admit: () => void }>
  >();
  private readonly closeSubscribed = new WeakSet<Promise<void>>();
  constructor(private readonly lifecycle: MemoryManagerLifecycle = {}) {
    lifecycle.prepare = (reload) => this.prepareManagersForReload(reload);
  }

  get gatewaySignal() {
    return this.lifecycle.gatewaySignal;
  }

  private get reload() {
    return this.lifecycle.reload;
  }

  track(manager: T, key: string): ManagerOwnership {
    let owner = this.managers.get(manager);
    if (!owner) {
      owner = {
        key,
        adapters: new Set(),
        retiring: false,
      };
      this.managers.set(manager, owner);
    }
    if (!this.settlementSubscribed.has(manager)) {
      this.settlementSubscribed.add(manager);
      void manager.watcherStartupSettled?.then(
        () => {
          for (const waiter of [...this.acquisitionWaiters]) {
            waiter();
          }
        },
        () => {
          for (const waiter of [...this.acquisitionWaiters]) {
            waiter();
          }
        },
      );
    }
    for (const waiter of [...this.acquisitionWaiters]) {
      waiter();
    }
    return owner;
  }

  async createProvider(
    manager: T,
    adapter: MemoryEmbeddingProviderAdapter,
    create: ProviderFactory,
  ) {
    const owner = this.managers.get(manager);
    if (!owner) {
      throw new Error("Memory manager has no lifecycle owner");
    }
    if (owner.retiring || this.reload?.retireRuntime || this.reload?.adapters.has(adapter)) {
      throw new MemoryManagerReloadError();
    }
    owner.adapters.add(adapter);
    return await create();
  }

  getProbeOwners(manager: T): readonly MemoryEmbeddingProviderAdapter[] {
    const owner = this.managers.get(manager);
    return owner ? [...owner.adapters] : [];
  }

  private prepareManagersForReload(reload: MemoryReloadState) {
    for (const [key, entry] of this.embeddingProbeCache) {
      if (reload.retireRuntime || entry.adapters.some((adapter) => reload.adapters.has(adapter))) {
        this.embeddingProbeCache.delete(key);
      }
    }
    return async () => {
      const selected = [...this.managers].filter(
        ([manager, owner]) =>
          owner.retiring ||
          reload.retireRuntime ||
          (reload.adapters.size > 0 && owner.adapters.size === 0) ||
          this.getProbeOwners(manager).some((adapter) => reload.adapters.has(adapter)),
      );
      for (const [manager, owner] of selected) {
        owner.retiring = true;
        if (this.cache.get(owner.key) === manager) {
          this.cache.delete(owner.key);
        }
        this.embeddingProbeCache.delete(owner.key);
      }
      const results = await Promise.allSettled([
        ...(reload.retireRuntime ? this.scopeOperations.values() : []),
        ...selected.map(([manager, owner]) => this.closeEntry(owner.key, manager)),
      ]);
      return {
        errors: results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      };
    };
  }

  async acquire(
    params: { agentId: string; purpose: MemoryIndexManagerPurpose },
    callbacks: MemoryManagerRegistryCallbacks<T>,
  ): Promise<T | null> {
    if (params.purpose === "maintenance" && (this.reload?.retireRuntime || this.closePromise)) {
      return null;
    }
    if (this.reload?.retireRuntime) {
      throw new MemoryManagerReloadError();
    }
    let expired = false;
    let operationStarted = false;
    let prepareSettled = false;
    let clearPendingSince: (() => void) | undefined;
    const outgoingPendingManagers = new Set<T>();
    const scopeKey = JSON.stringify([params.agentId, params.purpose]);
    const queuedBehindEarlierOperation = (this.scopeOperationCounts.get(scopeKey) ?? 0) > 0;
    this.scopeOperationCounts.set(scopeKey, (this.scopeOperationCounts.get(scopeKey) ?? 0) + 1);
    const queuedOperation = this.enqueueScopeOperation(params, async () => {
      operationStarted = true;
      for (const [manager, owner] of this.managers.entries()) {
        if (
          owner.key.startsWith(`${params.agentId}:`) &&
          owner.key.endsWith(`:${params.purpose}`) &&
          manager.watcherStartupPending
        ) {
          outgoingPendingManagers.add(manager);
        }
      }
      clearPendingSince?.();
      for (const waiter of [...this.acquisitionWaiters]) {
        waiter();
      }
      if (expired) {
        return null;
      }
      const prepared = await callbacks.prepare();
      prepareSettled = true;
      for (const waiter of [...this.acquisitionWaiters]) {
        waiter();
      }
      if (!prepared || expired) {
        return null;
      }
      const create = async () => {
        const manager = await prepared.create();
        this.track(manager, prepared.key);
        return manager;
      };
      if (params.purpose !== "default") {
        return await create();
      }
      const cachedManager = this.cache.get(prepared.key);
      await this.closeScopeUnlocked({
        agentId: params.agentId,
        purpose: params.purpose,
        ...(cachedManager && prepared.reuse(cachedManager) ? { exceptKey: prepared.key } : {}),
      });
      if (expired) {
        return null;
      }
      const existing = this.cache.get(prepared.key);
      if (existing) {
        return existing;
      }
      const manager = await create();
      this.cache.set(prepared.key, manager);
      return manager;
    });
    const operation = queuedOperation.promise;
    void operation.then(
      () => {
        const count = (this.scopeOperationCounts.get(scopeKey) ?? 1) - 1;
        if (count <= 0) {
          this.scopeOperationCounts.delete(scopeKey);
        } else {
          this.scopeOperationCounts.set(scopeKey, count);
        }
      },
      () => {
        const count = (this.scopeOperationCounts.get(scopeKey) ?? 1) - 1;
        if (count <= 0) {
          this.scopeOperationCounts.delete(scopeKey);
        } else {
          this.scopeOperationCounts.set(scopeKey, count);
        }
      },
    );
    for (const [manager, owner] of this.managers.entries()) {
      if (
        owner.key.startsWith(`${params.agentId}:`) &&
        owner.key.endsWith(`:${params.purpose}`) &&
        manager.watcherStartupPending
      ) {
        outgoingPendingManagers.add(manager);
      }
    }
    const blockedByEarlierOperation =
      queuedBehindEarlierOperation ||
      this.scopeOperations.has(scopeKey) ||
      outgoingPendingManagers.size > 0;
    if (
      params.purpose !== "default" ||
      (!blockedByEarlierOperation && !callbacks.acquireSignal) ||
      callbacks.acquireTimeoutMs === undefined ||
      !callbacks.acquireTimeoutError
    ) {
      return await operation;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let evaluateWait: (() => void) | undefined;
    let onAcquireAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<T | null>((_resolve, reject) => {
          const budgetMs = callbacks.acquireTimeoutMs!;
          const pendingSince = new Map<T, number>();
          clearPendingSince = () => pendingSince.clear();
          let watcherSettled = false;
          let callerSettled = false;
          const evaluate = () => {
            if (watcherSettled) {
              return;
            }
            const now = performance.now();
            const trackedPending: T[] = [];
            for (const [manager, owner] of this.managers.entries()) {
              if (
                owner.key.startsWith(`${params.agentId}:`) &&
                owner.key.endsWith(`:${params.purpose}`) &&
                manager.watcherStartupPending
              ) {
                trackedPending.push(manager);
              }
            }
            for (const manager of pendingSince.keys()) {
              if (!manager.watcherStartupPending) {
                pendingSince.delete(manager);
              }
            }
            const outgoingStillPending = [...outgoingPendingManagers].some(
              (manager) => manager.watcherStartupPending,
            );
            if (operationStarted && !outgoingStillPending) {
              watcherSettled = true;
              clearTimeout(timer);
              timer = undefined;
              return;
            }
            const blocking = operationStarted
              ? prepareSettled
                ? trackedPending.filter((manager) => outgoingPendingManagers.has(manager))
                : []
              : trackedPending;
            for (const manager of blocking) {
              if (!pendingSince.has(manager)) {
                pendingSince.set(manager, now);
              }
            }
            clearTimeout(timer);
            timer = undefined;
            if (blocking.length === 0) {
              return;
            }
            if (blocking.some((manager) => now - (pendingSince.get(manager) ?? now) >= budgetMs)) {
              watcherSettled = true;
              callerSettled = true;
              expired = true;
              reject(callbacks.acquireTimeoutError!(true));
              queuedOperation.remove();
              return;
            }
            const nextExpiry = Math.min(
              ...blocking.map((manager) => (pendingSince.get(manager) ?? now) + budgetMs),
            );
            timer = setTimeout(evaluate, Math.max(0, nextExpiry - now));
            timer.unref?.();
          };
          evaluateWait = evaluate;
          this.acquisitionWaiters.add(evaluate);
          if (callbacks.acquireSignal) {
            onAcquireAbort = () => {
              if (callerSettled) {
                return;
              }
              callerSettled = true;
              watcherSettled = true;
              expired = true;
              reject(callbacks.acquireSignal!.reason);
              queuedOperation.remove();
            };
            if (callbacks.acquireSignal.aborted) {
              onAcquireAbort();
              return;
            }
            callbacks.acquireSignal.addEventListener("abort", onAcquireAbort, { once: true });
          }
          evaluate();
        }),
      ]);
    } catch (error) {
      void operation.catch((operationError: unknown) => {
        log.warn(`memory manager acquisition failed after bounded wait: ${String(operationError)}`);
      });
      throw error;
    } finally {
      clearTimeout(timer);
      if (evaluateWait) {
        this.acquisitionWaiters.delete(evaluateWait);
      }
      if (onAcquireAbort && callbacks.acquireSignal) {
        callbacks.acquireSignal.removeEventListener("abort", onAcquireAbort);
      }
    }
  }

  async closeAll(): Promise<void> {
    const previous = this.closePromise ?? Promise.resolve();
    const operation = () => this.closeAllUnlocked();
    const closePromise = previous.then(operation, operation);
    this.closePromise = closePromise;
    await closePromise;
    if (this.closePromise === closePromise) {
      this.closePromise = null;
    }
  }

  async closeForAgent(params: {
    agentId: string;
    purpose: MemoryIndexManagerPurpose;
  }): Promise<void> {
    const scope = { agentId: normalizeAgentId(params.agentId), purpose: params.purpose };
    await this.enqueueScopeOperation(scope, () => this.closeScopeUnlocked(scope)).promise;
  }

  deleteIfCurrent(key: string, manager: T): void {
    this.managers.delete(manager);
    if (this.cache.get(key) === manager) {
      this.cache.delete(key);
    }
  }

  private enqueueScopeOperation<R>(
    params: { agentId: string; purpose: MemoryIndexManagerPurpose },
    operation: () => Promise<R>,
  ): { promise: Promise<R>; remove: () => boolean } {
    const key = JSON.stringify([params.agentId, params.purpose]);
    let resolveEntry!: (value: R) => void;
    let rejectEntry!: (error: unknown) => void;
    const promise = new Promise<R>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    const entry: ScopeQueueEntry = {
      task: operation as () => Promise<unknown>,
      resolve: resolveEntry as (value: never) => void,
      reject: rejectEntry,
      started: false,
      removed: false,
    };
    const admit = () => {
      if (entry.removed) {
        return;
      }
      let queue = this.scopeQueues.get(key);
      if (!queue) {
        let resolveDrain!: () => void;
        const drain = new Promise<void>((resolve) => {
          resolveDrain = resolve;
        });
        queue = { entries: [], running: false, drain, resolveDrain };
        this.scopeQueues.set(key, queue);
        this.scopeOperations.set(key, drain);
      }
      queue.entries.push(entry);
      this.pumpScopeQueue(key, queue);
    };
    let pendingAdmission: { entry: ScopeQueueEntry; admit: () => void } | undefined;
    let pendingClose: Promise<void> | undefined;
    if (this.closePromise) {
      pendingAdmission = { entry, admit };
      pendingClose = this.closePromise;
      const closePromise = pendingClose;
      let pending = this.pendingAdmissions.get(closePromise);
      if (!pending) {
        pending = new Set();
        this.pendingAdmissions.set(closePromise, pending);
      }
      pending.add(pendingAdmission);
      if (!this.closeSubscribed.has(closePromise)) {
        this.closeSubscribed.add(closePromise);
        void closePromise.then(
          () => {
            const admissions = [...(this.pendingAdmissions.get(closePromise) ?? [])];
            this.pendingAdmissions.delete(closePromise);
            for (const admission of admissions) {
              admission.admit();
            }
          },
          (error: unknown) => {
            const admissions = [...(this.pendingAdmissions.get(closePromise) ?? [])];
            this.pendingAdmissions.delete(closePromise);
            for (const admission of admissions) {
              if (!admission.entry.removed) {
                admission.entry.reject(error);
              }
            }
          },
        );
      }
    } else {
      admit();
    }
    return {
      promise,
      remove: () => {
        if (entry.started || entry.removed) {
          return false;
        }
        entry.removed = true;
        if (pendingAdmission && pendingClose) {
          this.pendingAdmissions.get(pendingClose)?.delete(pendingAdmission);
        }
        const queue = this.scopeQueues.get(key);
        if (queue) {
          const index = queue.entries.indexOf(entry);
          if (index >= 0) {
            queue.entries.splice(index, 1);
          }
          if (!queue.running && queue.entries.length === 0) {
            this.scopeQueues.delete(key);
            this.scopeOperations.delete(key);
            queue.resolveDrain();
          }
        }
        entry.resolve(null as never);
        return true;
      },
    };
  }

  private pumpScopeQueue(key: string, queue: ScopeQueue): void {
    if (queue.running) {
      return;
    }
    const entry = queue.entries[0];
    if (!entry) {
      if (this.scopeQueues.get(key) === queue) {
        this.scopeQueues.delete(key);
        this.scopeOperations.delete(key);
      }
      queue.resolveDrain();
      return;
    }
    queue.running = true;
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        if (entry.removed || queue.entries[0] !== entry) {
          queue.running = false;
          this.pumpScopeQueue(key, queue);
          return;
        }
        queue.entries.shift();
        entry.started = true;
        void entry
          .task()
          .then(
            (value) => entry.resolve(value as never),
            (error: unknown) => entry.reject(error),
          )
          .finally(() => {
            queue.running = false;
            this.pumpScopeQueue(key, queue);
          });
      });
  }

  private async closeAllUnlocked(): Promise<void> {
    const scopedOperations = Array.from(this.scopeOperations.values());
    if (scopedOperations.length > 0) {
      await Promise.allSettled(scopedOperations);
    }
    await this.closeEntries(
      [...this.managers]
        .filter(([manager, owner]) => owner.retiring || this.cache.get(owner.key) === manager)
        .map(([manager, owner]) => [owner.key, manager]),
    );
  }

  private async closeScopeUnlocked(params: {
    agentId: string;
    purpose: MemoryIndexManagerPurpose;
    exceptKey?: string;
  }): Promise<void> {
    const isScopedKey = (key: string) =>
      key !== params.exceptKey &&
      key.startsWith(`${params.agentId}:`) &&
      key.endsWith(`:${params.purpose}`);
    await this.closeEntries(
      Array.from(this.cache.entries()).filter(([key]) => isScopedKey(key)),
      params.agentId,
    );
  }

  private async closeEntry(key: string, manager: T): Promise<void> {
    await manager.close();
    this.deleteIfCurrent(key, manager);
  }

  private async closeEntries(entries: Array<[string, T]>, agentId?: string): Promise<void> {
    const reportFailure = (error: unknown): never => {
      const scope = agentId ? ` for agent ${agentId}` : "";
      log.warn(`failed to close memory index manager${scope}: ${String(error)}`);
      throw error;
    };
    const results = await Promise.allSettled(
      entries.map(([key, manager]) => this.closeEntry(key, manager).catch(reportFailure)),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw toErrorObject(failure.reason, "Failed to close memory index manager");
    }
  }
}
