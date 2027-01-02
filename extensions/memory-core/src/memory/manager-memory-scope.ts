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
  signal?: AbortSignal;
}): Promise<(indexedPath: string, size?: number) => boolean> {
  const { workspaceDir, settings } = params;
  const key = (relPath: string) => (process.platform === "win32" ? relPath.toLowerCase() : relPath);
  params.signal?.throwIfAborted();
  const listed = await (params.files?.listFiles ?? listMemoryFiles)(
    workspaceDir,
    settings.extraPaths,
    settings.multimodal,
    undefined,
    settings.excludePaths,
    undefined,
    () => params.signal?.throwIfAborted(),
  );
  params.signal?.throwIfAborted();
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
