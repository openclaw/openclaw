import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type CurrentSnapshotModule = Pick<
  typeof import("./current-plugin-metadata-snapshot.js"),
  "adoptCurrentPluginMetadataSnapshotIfAbsent" | "getCurrentPluginMetadataSnapshot"
>;
export type SnapshotLoaderModule = Pick<
  typeof import("./plugin-metadata-snapshot.js"),
  "resolvePluginMetadataSnapshot" | "loadPluginMetadataSnapshot"
>;
export type MetadataPolicyReaders = Pick<
  typeof import("./manifest-metadata-scan.js"),
  "listOpenClawPluginManifestMetadata"
> &
  Pick<typeof import("../secrets/provider-env-vars.js"), "listKnownProviderAuthEnvVarNamesCore">;

type SnapshotReaderSlot = Partial<
  CurrentSnapshotModule &
    SnapshotLoaderModule &
    MetadataPolicyReaders &
    Pick<typeof import("../agents/model-catalog-manifest.js"), "findSnapshotModelDisplayName">
>;

const readerLifetime = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginMetadataSnapshotReaderCustody"),
  () => ({ owners: 0 }),
);
const readerKeys = [
  "adoptCurrentPluginMetadataSnapshotIfAbsent",
  "getCurrentPluginMetadataSnapshot",
  "findSnapshotModelDisplayName",
  "resolvePluginMetadataSnapshot",
  "loadPluginMetadataSnapshot",
  "listOpenClawPluginManifestMetadata",
  "listKnownProviderAuthEnvVarNamesCore",
] as const satisfies readonly (keyof SnapshotReaderSlot)[];

export const snapshotReaderSlot = resolveGlobalSingleton<SnapshotReaderSlot>(
  Symbol.for("openclaw.pluginMetadataSnapshotReaders"),
  () => ({}),
  (readers) => {
    if (!readerLifetime.owners) {
      for (const key of readerKeys) {
        delete readers[key];
      }
    }
  },
  "close-only",
);

export function retainPluginMetadataSnapshotReaders(): () => void {
  readerLifetime.owners = 1;
  for (const key of readerKeys) {
    let reader = snapshotReaderSlot[key];
    Object.defineProperty(snapshotReaderSlot, key, {
      configurable: true,
      enumerable: true,
      get: () => reader,
      set: (next: SnapshotReaderSlot[typeof key]) => {
        reader ??= next;
      },
    });
  }
  return () => {
    readerLifetime.owners = 0;
    for (const key of readerKeys) {
      Object.defineProperty(snapshotReaderSlot, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: snapshotReaderSlot[key],
      });
    }
  };
}

export function registerPluginMetadataSnapshotReaders(readers: SnapshotReaderSlot): void {
  Object.assign(snapshotReaderSlot, readers);
}
