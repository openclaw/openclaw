import { createRequire } from "node:module";
import {
  snapshotReaderSlot,
  type CurrentSnapshotModule,
  type SnapshotLoaderModule,
} from "./plugin-metadata-snapshot-readers.js";

const require = createRequire(import.meta.url);

function createModuleLoader(candidates: readonly string[]): () => unknown {
  let loaded: unknown;
  let attempted = false;
  return () => {
    if (loaded) {
      return loaded;
    }
    if (attempted) {
      return null;
    }
    attempted = true;
    for (const candidate of candidates) {
      try {
        loaded = require(candidate);
        return loaded;
      } catch {}
    }
    return null;
  };
}

const loadSnapshotLoaderModule = createModuleLoader([
  "./plugin-metadata-snapshot.js",
  "./plugin-metadata-snapshot.ts",
]) as () => SnapshotLoaderModule | null;

export function getCurrentPluginMetadataSnapshotRuntime(
  params: Parameters<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]>[0],
): ReturnType<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]> {
  return snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.(params);
}

export function findSnapshotModelDisplayNameRuntime(
  ...params: Parameters<NonNullable<typeof snapshotReaderSlot.findSnapshotModelDisplayName>>
): string | undefined {
  return snapshotReaderSlot.findSnapshotModelDisplayName?.(...params);
}

export function adoptCurrentPluginMetadataSnapshotIfAbsentRuntime(
  snapshot: Parameters<CurrentSnapshotModule["adoptCurrentPluginMetadataSnapshotIfAbsent"]>[0],
  options: Parameters<CurrentSnapshotModule["adoptCurrentPluginMetadataSnapshotIfAbsent"]>[1],
): void {
  snapshotReaderSlot.adoptCurrentPluginMetadataSnapshotIfAbsent?.(snapshot, options);
}

export function resolvePluginMetadataSnapshotRuntime(
  params: Parameters<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]>[0],
): ReturnType<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]> | undefined {
  const resolver =
    snapshotReaderSlot.resolvePluginMetadataSnapshot ??
    loadSnapshotLoaderModule()?.resolvePluginMetadataSnapshot;
  return resolver?.(params);
}
