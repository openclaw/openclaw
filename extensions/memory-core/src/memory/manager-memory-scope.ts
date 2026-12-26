import path from "node:path";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import {
  listMemoryFiles,
  runWithConcurrency,
  type MemoryWorkspaceFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";

const isSourceScanError = (error: unknown) =>
  error instanceof Error && error.name === "MemorySourceScanError";
const SCOPE_DISCOVERY_TIMEOUT_MS = 5_000;

export function isMemoryScopeDiscoveryTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "MemoryScopeDiscoveryTimeoutError";
}

async function listWithinDeadline<T>(run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("memory scope discovery timed out");
          error.name = "MemoryScopeDiscoveryTimeoutError";
          reject(error);
        }, SCOPE_DISCOVERY_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function createMemoryScopeMatcher(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
  files?: Pick<MemoryWorkspaceFiles, "listFiles">;
  signal?: AbortSignal;
}): Promise<(indexedPath: string, size?: number) => boolean> {
  const { workspaceDir, settings } = params;
  const key = (relPath: string) => (process.platform === "win32" ? relPath.toLowerCase() : relPath);
  const list = (extraPaths: typeof settings.extraPaths): Promise<string[]> =>
    listWithinDeadline<string[]>(() =>
      (params.files?.listFiles ?? listMemoryFiles)(
        workspaceDir,
        extraPaths,
        settings.multimodal,
        undefined,
        settings.excludePaths,
      ),
    );
  let listed: string[];
  try {
    listed = await list(settings.extraPaths);
  } catch (error) {
    if (
      !settings.extraPaths.length ||
      !(isSourceScanError(error) || isMemoryScopeDiscoveryTimeout(error))
    ) {
      throw error;
    }
    const folders = await runWithConcurrency(
      settings.extraPaths.map((entry) => async () => {
        params.signal?.throwIfAborted();
        try {
          return await list([entry]);
        } catch (folderError) {
          if (isSourceScanError(folderError) || isMemoryScopeDiscoveryTimeout(folderError)) {
            return null;
          }
          throw folderError;
        }
      }),
      4,
    );
    const readable = folders.filter((folder) => folder !== null);
    if (readable.length) {
      listed = readable.flat();
    } else {
      params.signal?.throwIfAborted();
      try {
        listed = await list([]);
      } catch {
        throw error;
      }
    }
  }
  const indexable = new Set(
    listed.map((file) => key(path.relative(workspaceDir, file).replace(/\\/g, "/"))),
  );
  return (indexedPath, size) =>
    indexable.has(key(indexedPath)) &&
    !(
      classifyMemoryMultimodalPath(path.resolve(workspaceDir, indexedPath), settings.multimodal) &&
      (size ?? 0) > settings.multimodal.maxFileBytes
    );
}
