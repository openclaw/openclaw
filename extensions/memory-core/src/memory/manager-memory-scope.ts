import path from "node:path";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import {
  listMemoryFiles,
  type MemoryWorkspaceFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";

export async function createMemoryScopeMatcher(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
  files?: Pick<MemoryWorkspaceFiles, "listFiles">;
}): Promise<(indexedPath: string, size?: number) => boolean> {
  const { workspaceDir, settings } = params;
  const key = (relPath: string) => (process.platform === "win32" ? relPath.toLowerCase() : relPath);
  const list = (extraPaths: typeof settings.extraPaths) =>
    (params.files?.listFiles ?? listMemoryFiles)(
      workspaceDir,
      extraPaths,
      settings.multimodal,
      undefined,
      settings.excludePaths,
    );
  let listed: string[];
  try {
    listed = await list(settings.extraPaths);
  } catch (error) {
    if (!settings.extraPaths.length) {
      throw error;
    }
    const folders = await Promise.allSettled(settings.extraPaths.map((entry) => list([entry])));
    const readable = folders.flatMap((folder) =>
      folder.status === "fulfilled" ? [folder.value] : [],
    );
    if (readable.length) {
      listed = readable.flat();
    } else {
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
