// Memory Core owns detached search-time index maintenance lifecycle.
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { MemoryIndexRevisionConflictError } from "./manager-db-kernel.js";
import { isMemoryEmbeddingOperationError } from "./manager-embedding-errors.js";
import type { MemoryReindexRetryState } from "./manager-sync-base.js";
import { MEMORY_SYNC_DEFERRED, type MemorySyncOutcome } from "./manager-sync-outcome.js";

type MemorySearchMaintenanceManager = {
  adoptReindexRetryState(generation: MemoryReindexRetryState): void;
  takeReindexRetryStateForMaintenance(): MemoryReindexRetryState;
  status(): { dirty?: boolean; lastSyncError?: string };
  statusAsync?(): Promise<{ dirty?: boolean; lastSyncError?: string }>;
  close(): Promise<void>;
};

const activeMaintenanceClosers = new WeakMap<object, Set<() => void>>();

export function abortMemorySearchMaintenance(owner: object): void {
  const closers = activeMaintenanceClosers.get(owner);
  if (!closers) {
    return;
  }
  for (const close of closers) {
    close();
  }
}

function trackActiveMaintenance(owner: object, onAbort: () => void) {
  let closers = activeMaintenanceClosers.get(owner);
  if (!closers) {
    closers = new Set();
    activeMaintenanceClosers.set(owner, closers);
  }
  closers.add(onAbort);
  return () => {
    closers.delete(onAbort);
    if (closers.size === 0) {
      activeMaintenanceClosers.delete(owner);
    }
  };
}

export async function runMemorySearchMaintenance<
  TManager extends MemorySearchMaintenanceManager = MemorySearchMaintenanceManager,
>(params: {
  reason: string;
  owner: object;
  isOwnerClosing: () => boolean;
  takeDirtyGeneration: () => MemoryReindexRetryState;
  restoreDirtyGeneration: (generation: MemoryReindexRetryState) => void;
  acquireManager: () => Promise<TManager | null>;
  syncManager: (
    manager: TManager,
    syncParams: { reason: string; force?: boolean },
  ) => Promise<void>;
  abortManager: (manager: TManager) => void;
  onEmbeddingError?: (error: unknown) => void;
}): Promise<MemorySyncOutcome> {
  if (params.isOwnerClosing()) {
    return undefined;
  }
  const dirtyGeneration = params.takeDirtyGeneration();
  let manager: TManager | null;
  try {
    manager = await params.acquireManager();
  } catch (err) {
    params.restoreDirtyGeneration(dirtyGeneration);
    throw toErrorObject(err, "Memory search maintenance manager acquisition failed");
  }
  if (!manager) {
    params.restoreDirtyGeneration(dirtyGeneration);
    return undefined;
  }
  if (params.isOwnerClosing()) {
    params.restoreDirtyGeneration(dirtyGeneration);
    await manager.close();
    return undefined;
  }

  let maintenanceError: Error | undefined;
  let incompleteReason: MemorySyncOutcome;
  const untrack = trackActiveMaintenance(params.owner, () => params.abortManager(manager));
  try {
    // The transient manager owns exactly this handed-off generation, merged with
    // its initial repair state. Full-retry flags still select rebuilds in runSync.
    manager.adoptReindexRetryState(dirtyGeneration);
    const runSync = (syncParams: { reason: string; force?: boolean }) =>
      params.syncManager(manager, syncParams);
    try {
      await runSync({ reason: params.reason });
    } catch (err) {
      if (!(err instanceof MemoryIndexRevisionConflictError)) {
        throw err;
      }
      // Retry only this automatic generation. The failed sync released its reindex
      // lease, and the next shadow build starts from the newest live revision.
      await runSync({ reason: params.reason, force: true });
    }
    const status = await readMemorySearchManagerStatus(manager);
    if (status.dirty === true) {
      // Return remaining work, including edits skipped by a completed full rebuild.
      const remaining = manager.takeReindexRetryStateForMaintenance();
      params.restoreDirtyGeneration(remaining);
      incompleteReason =
        status.lastSyncError ??
        (remaining.memoryFullRetryDirty || remaining.sessionsFullRetryDirty
          ? MEMORY_SYNC_DEFERRED
          : undefined);
    }
  } catch (err) {
    params.restoreDirtyGeneration(dirtyGeneration);
    maintenanceError = toErrorObject(err, "Memory search maintenance failed");
  } finally {
    untrack();
  }
  try {
    await manager.close();
  } catch (err) {
    maintenanceError ??= toErrorObject(err, "Memory search maintenance close failed");
  }
  if (maintenanceError) {
    if (!params.isOwnerClosing() && isMemoryEmbeddingOperationError(maintenanceError)) {
      params.onEmbeddingError?.(maintenanceError);
    }
    throw maintenanceError;
  }
  return incompleteReason;
}
