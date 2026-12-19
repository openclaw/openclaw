import path from "node:path";
import { enforceSessionDiskBudget } from "./disk-budget.js";
import { planSessionEntryMaintenance } from "./store-maintenance-plan.js";
import { collectSessionMaintenancePreserveKeysForStore } from "./store-maintenance-preserve.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";
import {
  countUnarchivedSessionEntries,
  normalizeResolvedMaintenanceConfigInput,
  type ResolvedSessionMaintenanceConfig,
  type ResolvedSessionMaintenanceConfigInput,
} from "./store-maintenance.js";
import type { SessionEntry } from "./types.js";

type RemovedSessionFiles = Map<string, string | undefined>;

type RemovedSessionArtifactCleanup = {
  archiveRemovedSessionTranscripts: (params: {
    removedSessionFiles: Iterable<[string, string | undefined]>;
    referencedSessionIds: ReadonlySet<string>;
    storePath: string;
  }) => Promise<Set<string>>;
  cleanupArchivedSessionTranscripts: (params: {
    directories: string[];
    rules: Array<{ reason: "deleted" | "reset"; olderThanMs: number }>;
  }) => Promise<void>;
};

type FileBackedSessionStoreMaintenanceParams = {
  storePath: string;
  store: Record<string, SessionEntry>;
  maintenanceConfig?: ResolvedSessionMaintenanceConfigInput;
  log: NonNullable<Parameters<typeof enforceSessionDiskBudget>[0]["log"]>;
  artifacts: RemovedSessionArtifactCleanup;
  commitReducedStore?: () => Promise<void>;
};

function collectReferencedSessionIds(store: Record<string, SessionEntry>): Set<string> {
  return new Set(
    Object.values(store)
      .map((entry) => entry?.sessionId)
      .filter((id): id is string => Boolean(id)),
  );
}

async function cleanupRemovedSessionArtifacts(params: {
  operation: FileBackedSessionStoreMaintenanceParams;
  maintenance: ResolvedSessionMaintenanceConfig;
  removedSessionFiles: RemovedSessionFiles;
  referencedSessionIds: ReadonlySet<string>;
}): Promise<void> {
  const archivedDirs = await params.operation.artifacts.archiveRemovedSessionTranscripts({
    removedSessionFiles: params.removedSessionFiles,
    referencedSessionIds: params.referencedSessionIds,
    storePath: params.operation.storePath,
  });
  if (params.maintenance.resetArchiveRetentionMs == null) {
    return;
  }
  const targetDirs =
    archivedDirs.size > 0
      ? [...archivedDirs]
      : [path.dirname(path.resolve(params.operation.storePath))];
  await params.operation.artifacts
    .cleanupArchivedSessionTranscripts({
      directories: targetDirs,
      rules: [
        { reason: "deleted", olderThanMs: params.maintenance.resetArchiveRetentionMs },
        { reason: "reset", olderThanMs: params.maintenance.resetArchiveRetentionMs },
      ],
    })
    .catch((error: unknown) => {
      params.operation.log.warn("session transcript archive retention cleanup failed", {
        error: String(error),
      });
    });
}

export async function applyFileBackedSessionStoreMaintenance(
  params: FileBackedSessionStoreMaintenanceParams,
): Promise<void> {
  const maintenance = params.maintenanceConfig
    ? normalizeResolvedMaintenanceConfigInput(params.maintenanceConfig)
    : resolveMaintenanceConfig();
  const protection = await collectSessionMaintenancePreserveKeysForStore({
    storePath: params.storePath,
    store: params.store,
  });

  const warnOnly = maintenance.mode === "warn";
  if (!warnOnly) {
    const removedSessionFiles = new Map<string, string | undefined>();
    planSessionEntryMaintenance({
      maintenance,
      initialUnarchivedCount: countUnarchivedSessionEntries(params.store),
      readPreserveKeys: () => protection.keys,
      deferArchiving: protection.deferArchiving,
      readAgeCandidates: () => params.store,
      readCapCandidates: () => ({ store: params.store, maxEntries: maintenance.maxEntries }),
      onRemoved: ({ entry }) => {
        removedSessionFiles.set(entry.sessionId, undefined);
      },
    });
    await cleanupRemovedSessionArtifacts({
      operation: params,
      maintenance,
      removedSessionFiles,
      referencedSessionIds: collectReferencedSessionIds(params.store),
    });
  }

  await enforceSessionDiskBudget({
    store: params.store,
    storePath: params.storePath,
    maintenance,
    warnOnly,
    log: params.log,
    ...(!warnOnly
      ? { preserveKeys: protection.keys, commitEvictedIndex: params.commitReducedStore }
      : {}),
  });
}
