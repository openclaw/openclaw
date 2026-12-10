/**
 * Lazy bridge for plugin metadata snapshot reads. The snapshot modules pull
 * the control-plane context (installed-plugin index/kysely), which light
 * shared modules and doctor closures must not cold-load at import time.
 *
 * The snapshot module registers its reader here at eval time, so any process
 * that published or scoped a snapshot serves reads through the registered
 * instance. Only snapshot resolution cold-loads the metadata system (built code
 * loads .js; source/jiti paths resolve .ts); current reads never start discovery.
 */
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
      } catch {
        // Try source/runtime candidates in order.
      }
    }
    return null;
  };
}

const loadSnapshotLoaderModule = createModuleLoader([
  "./plugin-metadata-snapshot.js",
  "./plugin-metadata-snapshot.ts",
]) as () => SnapshotLoaderModule | null;

/** Reads the already-published snapshot without waking a cold metadata graph. */
export function getCurrentPluginMetadataSnapshotRuntime(
  params: Parameters<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]>[0],
): ReturnType<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]> {
  return snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.(params);
}

/** Only a loaded metadata owner can name a row from this captured snapshot. */
export function findSnapshotModelDisplayNameRuntime(
  ...params: Parameters<NonNullable<typeof snapshotReaderSlot.findSnapshotModelDisplayName>>
): string | undefined {
  return snapshotReaderSlot.findSnapshotModelDisplayName?.(...params);
}

/** Publishes through the loaded lifecycle owner without waking a cold metadata system. */
export function adoptCurrentPluginMetadataSnapshotIfAbsentRuntime(
  snapshot: Parameters<CurrentSnapshotModule["adoptCurrentPluginMetadataSnapshotIfAbsent"]>[0],
  options: Parameters<CurrentSnapshotModule["adoptCurrentPluginMetadataSnapshotIfAbsent"]>[1],
): void {
  snapshotReaderSlot.adoptCurrentPluginMetadataSnapshotIfAbsent?.(snapshot, options);
}

/**
 * Resolves a plugin metadata snapshot, or undefined when the metadata system
 * is unavailable (cold test workers without a CJS TS hook); callers treat that
 * as "no manifest policies exist".
 */
export function resolvePluginMetadataSnapshotRuntime(
  params: Parameters<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]>[0],
): ReturnType<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]> | undefined {
  const resolver =
    snapshotReaderSlot.resolvePluginMetadataSnapshot ??
    loadSnapshotLoaderModule()?.resolvePluginMetadataSnapshot;
  return resolver?.(params);
}
