import fs from "node:fs/promises";
import path from "node:path";
import { resolveLlamaCppDataDir } from "./defaults.js";

const STALE_DOWNLOAD_MS = 10 * 60_000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const PARTIAL_SUFFIX = new RegExp(`\\.partial-${UUID}$`, "u");
const EXTRACT_NAME = new RegExp(`^\\.extract-${UUID}$`, "u");
const DOWNLOAD_NAME = new RegExp(
  `^\\.download-${UUID}-llama-b\\d+-bin-(?:(?:macos|ubuntu)-(?:arm64|x64)\\.tar\\.gz|win-(?:cpu-(?:arm64|x64)|cuda-\\d+\\.\\d+-x64)\\.zip)(?:\\.partial-${UUID})?$`,
  "u",
);

async function warnCleanup(file: string, error: unknown): Promise<void> {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return;
  }
  // Keep logging out of the setup/doctor cold-load closure.
  const { createSubsystemLogger } = await import("openclaw/plugin-sdk/logging-core");
  createSubsystemLogger("llama-cpp").warn(
    `Could not clean up stale download ${file}: ${String(error)}`,
  );
}

async function isStaleTree(file: string, cutoff: number): Promise<boolean> {
  const stat = await fs.lstat(file);
  if (stat.mtimeMs >= cutoff) {
    return false;
  }
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(file)) {
      if (!(await isStaleTree(path.join(file, name), cutoff))) {
        return false;
      }
    }
  }
  return true;
}

async function cleanupStaleEntries(
  directory: string,
  match: (name: string) => "file" | "directory" | undefined,
): Promise<void> {
  // Installs are only serialized in-process. Keep anything modified in the last
  // ten minutes: active downloads update their partial's mtime as they write.
  // Extraction parents may be old while descendants are still being written,
  // so require the entire tree to be idle. A >10-minute stalled writer may lose
  // its staging files and need a retry; this deliberately is not resume support.
  const cutoff = Date.now() - STALE_DOWNLOAD_MS;
  try {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const kind = match(entry.name);
      if ((kind === "file" && entry.isFile()) || (kind === "directory" && entry.isDirectory())) {
        const file = path.join(directory, entry.name);
        try {
          if (await isStaleTree(file, cutoff)) {
            await fs.rm(file, { recursive: kind === "directory", force: true });
          }
        } catch (error) {
          await warnCleanup(file, error);
        }
      }
    }
  } catch (error) {
    await warnCleanup(directory, error);
  }
}

export async function cleanupLlamaCppModelDownloads(
  cacheDir: string,
  destination?: string,
): Promise<void> {
  await cleanupStaleEntries(cacheDir, (name) => {
    const suffix = PARTIAL_SUFFIX.exec(name);
    if (!suffix || suffix.index === 0) {
      return undefined;
    }
    return destination === undefined || name.slice(0, suffix.index) === path.basename(destination)
      ? "file"
      : undefined;
  });
}

export async function cleanupLlamaCppRuntimeDownloads(): Promise<void> {
  await cleanupStaleEntries(resolveLlamaCppDataDir(), (name) =>
    EXTRACT_NAME.test(name) ? "directory" : DOWNLOAD_NAME.test(name) ? "file" : undefined,
  );
}

export async function cleanupLlamaCppSetupDownloads(cacheDir: string): Promise<void> {
  await Promise.all([cleanupLlamaCppModelDownloads(cacheDir), cleanupLlamaCppRuntimeDownloads()]);
}
