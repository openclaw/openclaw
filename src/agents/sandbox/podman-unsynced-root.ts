import fs from "node:fs/promises";

type PodmanStoreInfo = {
  configFile?: unknown;
  graphOptions?: Record<string, unknown> | null;
  graphStatus?: Record<string, unknown> | null;
} | null;

/**
 * Reads the storage settings file of a local Podman that can start a container without a flush of
 * the whole host disk when it stops. `--storage-opt` replaces every configured storage option.
 */
export function readPodmanVolatileStorageConfigFile(storeJson: string): string | undefined {
  const store: PodmanStoreInfo = JSON.parse(storeJson);
  return Object.keys(store?.graphOptions ?? {}).length === 0 &&
    store?.graphStatus?.["Supports volatile"] === "true" &&
    typeof store.configFile === "string"
    ? store.configFile
    : undefined;
}

/** Global Podman flags for the start of a container with a read-only root. */
export async function resolvePodmanUnsyncedRootArgs(
  storageConfigFile: string | undefined,
): Promise<string[]> {
  if (!storageConfigFile) {
    return [];
  }
  // Podman does not report `disable-volatile`, and the operator can edit these files at any time.
  for (const file of ["/etc/containers/storage.conf", storageConfigFile]) {
    const exists = await fs.access(file).then(
      () => true,
      (error: unknown) => !(error instanceof Error && "code" in error && error.code === "ENOENT"),
    );
    if (exists) {
      return [];
    }
  }
  return ["--storage-opt", "overlay.mountopt=volatile"];
}
