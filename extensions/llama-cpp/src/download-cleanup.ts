import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE, resolveLlamaCppDataDir } from "./defaults.js";
import { LLAMA_CPP_MEDIA_RECIPES } from "./media-catalog.js";
import { LLAMA_CPP_MODEL_RECIPES } from "./model-catalog.js";

const STALE_DOWNLOAD_MS = 10 * 60_000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const PARTIAL_SUFFIX = new RegExp(`\\.partial-${UUID}$`, "u");
const EXTRACT_NAME = new RegExp(`^\\.extract-${UUID}$`, "u");
const DOWNLOAD_NAME = new RegExp(
  `^\\.download-${UUID}-llama-b\\d+-bin-(?:(?:macos|ubuntu(?:-cuda-\\d+\\.\\d+)?)-(?:arm64|x64)\\.tar\\.gz|win-(?:cpu-(?:arm64|x64)|cuda-\\d+\\.\\d+-x64)\\.zip)(?:\\.partial-${UUID})?$`,
  "u",
);

async function warnCleanup(file: string, error: unknown, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return;
  }
  // Keep logging out of the setup/doctor cold-load closure.
  const { createSubsystemLogger } = await import("openclaw/plugin-sdk/logging-core");
  createSubsystemLogger("llama-cpp").warn(
    `Could not clean up stale download ${file}: ${String(error)}`,
  );
}

async function isStaleTree(file: string, cutoff: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const stat = await fs.lstat(file);
  if (stat.mtimeMs >= cutoff) {
    return false;
  }
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(file)) {
      if (!(await isStaleTree(path.join(file, name), cutoff, signal))) {
        return false;
      }
    }
  }
  return true;
}

async function cleanupStaleEntries(
  directory: string,
  match: (name: string) => "file" | "directory" | undefined,
  signal?: AbortSignal,
): Promise<void> {
  // Installs are only serialized in-process. Keep anything modified in the last
  // ten minutes: active downloads update their partial's mtime as they write.
  // Extraction parents may be old while descendants are still being written,
  // so require the entire tree to be idle. A >10-minute stalled writer may lose
  // its staging files and need a retry; this deliberately is not resume support.
  signal?.throwIfAborted();
  const cutoff = Date.now() - STALE_DOWNLOAD_MS;
  try {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const kind = match(entry.name);
      if ((kind === "file" && entry.isFile()) || (kind === "directory" && entry.isDirectory())) {
        const file = path.join(directory, entry.name);
        try {
          if (await isStaleTree(file, cutoff, signal)) {
            signal?.throwIfAborted();
            await fs.rm(file, { recursive: kind === "directory", force: true });
          }
        } catch (error) {
          await warnCleanup(file, error, signal);
        }
      }
    }
  } catch (error) {
    await warnCleanup(directory, error, signal);
  }
}

export async function cleanupLlamaCppModelDownloads(
  cacheDir: string,
  destinations: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  await cleanupStaleEntries(
    cacheDir,
    (name) => {
      const suffix = PARTIAL_SUFFIX.exec(name);
      if (!suffix || suffix.index === 0) {
        return undefined;
      }
      return destinations.includes(name.slice(0, suffix.index)) ? "file" : undefined;
    },
    signal,
  );
}

export async function cleanupLlamaCppRuntimeDownloads(signal?: AbortSignal): Promise<void> {
  await cleanupStaleEntries(
    resolveLlamaCppDataDir(),
    (name) =>
      EXTRACT_NAME.test(name) ? "directory" : DOWNLOAD_NAME.test(name) ? "file" : undefined,
    signal,
  );
}

export async function cleanupLlamaCppSetupDownloads(
  cacheDir: string,
  signal?: AbortSignal,
): Promise<void> {
  // The configured cache may be shared. An arbitrary basename does not identify our download.
  const destinations = [
    DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE,
    ...LLAMA_CPP_MODEL_RECIPES.flatMap(({ artifact, draft }) =>
      draft ? [artifact.fileName, draft.artifact.fileName] : [artifact.fileName],
    ),
    ...LLAMA_CPP_MEDIA_RECIPES.flatMap(({ model, projector }) => [
      model.fileName,
      projector.fileName,
    ]),
  ];
  await Promise.all([
    cleanupLlamaCppModelDownloads(cacheDir, destinations, signal),
    cleanupLlamaCppRuntimeDownloads(signal),
  ]);
}
