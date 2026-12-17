import { resolveConfigWidePluginManifestRegistry } from "../../../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../../../infra/map-size.js";
import {
  withPluginMetadataSnapshotScope,
  type PluginMetadataSnapshotScopeRunner,
} from "../../../plugins/current-plugin-metadata-snapshot.js";
import { withDeferredPluginDoctorMigrations } from "../../../plugins/doctor-contract-registry.js";
import {
  createPluginCache,
  getPluginMetadataSnapshotCache,
  withPluginCache,
  type PluginCache,
} from "../../../plugins/plugin-cache.js";
import {
  isPluginMetadataSnapshotCompatible,
  loadPluginMetadataSnapshot,
  MAX_CACHED_PLUGIN_METADATA_SNAPSHOTS,
  rebasePluginMetadataSnapshotManifestRegistry,
  type PluginMetadataSnapshot,
} from "../../../plugins/plugin-metadata-snapshot.js";

export type DoctorPluginMetadataSnapshotState = {
  current?: PluginMetadataSnapshot;
  inventoryChanged?: boolean;
};

type DoctorPluginMetadataSnapshotScope = AsyncDisposable & {
  run: PluginMetadataSnapshotScopeRunner;
  invalidate: () => void;
};

const configWideDoctorSnapshots = new WeakSet<PluginMetadataSnapshot>();

export function resolveConfigWideDoctorPluginMetadataSnapshot(params: {
  snapshot: PluginMetadataSnapshot;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): PluginMetadataSnapshot {
  if (configWideDoctorSnapshots.has(params.snapshot)) {
    return params.snapshot;
  }
  const manifestRegistry = resolveConfigWidePluginManifestRegistry({
    config: params.config,
    env: params.env,
    allowCurrent: false,
  });
  const snapshot =
    manifestRegistry === params.snapshot.manifestRegistry
      ? params.snapshot
      : rebasePluginMetadataSnapshotManifestRegistry(params.snapshot, manifestRegistry);
  configWideDoctorSnapshots.add(snapshot);
  return snapshot;
}

export function createDoctorPluginMetadataSnapshotScope(params: {
  getBaseSnapshot?: () => PluginMetadataSnapshot | undefined;
  env?: NodeJS.ProcessEnv;
  getDeferredPluginIds?: () => readonly string[];
}): DoctorPluginMetadataSnapshotScope {
  const env = params.env ?? process.env;
  const snapshotsByWorkspace = new Map<string | undefined, PluginMetadataSnapshot>();
  let currentBaseSnapshot: PluginMetadataSnapshot | undefined;
  const ownedCaches = new Set<PluginCache>();
  const createOwnedCache = () => {
    const cache = createPluginCache();
    ownedCaches.add(cache);
    return cache;
  };
  let cache = createOwnedCache();

  const refreshBaseSnapshot = () => {
    const nextBaseSnapshot = params.getBaseSnapshot?.();
    if (nextBaseSnapshot === currentBaseSnapshot) {
      return;
    }
    currentBaseSnapshot = nextBaseSnapshot;
    cache = nextBaseSnapshot
      ? getPluginMetadataSnapshotCache(nextBaseSnapshot)
      : createOwnedCache();
    snapshotsByWorkspace.clear();
    if (nextBaseSnapshot && nextBaseSnapshot.pluginIds === undefined) {
      snapshotsByWorkspace.set(nextBaseSnapshot.workspaceDir, nextBaseSnapshot);
    }
  };

  const resolveSnapshot = (config: OpenClawConfig, workspaceDir: string | undefined) => {
    const inheritedBase =
      workspaceDir === undefined && currentBaseSnapshot?.pluginIds === undefined
        ? currentBaseSnapshot
        : undefined;
    const current = [snapshotsByWorkspace.get(workspaceDir), inheritedBase].find(
      (snapshot) =>
        snapshot &&
        isPluginMetadataSnapshotCompatible({
          snapshot,
          config,
          env,
          workspaceDir: workspaceDir ?? snapshot.workspaceDir,
        }),
    );
    const snapshot = resolveConfigWideDoctorPluginMetadataSnapshot({
      snapshot:
        current ??
        loadPluginMetadataSnapshot({
          config,
          env,
          ...(workspaceDir ? { workspaceDir } : {}),
        }),
      config,
      env,
    });
    snapshotsByWorkspace.delete(workspaceDir);
    snapshotsByWorkspace.set(workspaceDir, snapshot);
    pruneMapToMaxSize(snapshotsByWorkspace, MAX_CACHED_PLUGIN_METADATA_SNAPSHOTS);
    return snapshot;
  };

  const run: PluginMetadataSnapshotScopeRunner = (scope, operation) => {
    refreshBaseSnapshot();
    return withDeferredPluginDoctorMigrations(params.getDeferredPluginIds?.() ?? [], () =>
      withPluginCache(cache, () => {
        const snapshot = resolveSnapshot(scope.config, scope.workspaceDir);
        return withPluginMetadataSnapshotScope(snapshot, operation, {
          config: scope.config,
          env,
          ...(scope.workspaceDir ? { workspaceDir: scope.workspaceDir } : {}),
        });
      }),
    );
  };

  return {
    async [Symbol.asyncDispose]() {
      await Promise.all([...ownedCaches].map((owned) => owned[Symbol.asyncDispose]()));
      ownedCaches.clear();
    },
    run,
    invalidate: () => {
      currentBaseSnapshot = undefined;
      snapshotsByWorkspace.clear();
      cache = createOwnedCache();
    },
  };
}
