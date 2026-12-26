import path from "node:path";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { createMemoryFileScope } from "openclaw/plugin-sdk/memory-core-host-engine-storage";

export function createMemoryScopeMatcher(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
}): (indexedPath: string, size?: number) => boolean {
  const { workspaceDir, settings } = params;
  const inScope = createMemoryFileScope(
    workspaceDir,
    settings.extraPaths,
    settings.multimodal,
    settings.excludePaths,
  );
  return (indexedPath, size) => {
    const absPath = path.resolve(workspaceDir, indexedPath);
    return (
      inScope(absPath) &&
      !(
        classifyMemoryMultimodalPath(absPath, settings.multimodal) &&
        (size ?? 0) > settings.multimodal.maxFileBytes
      )
    );
  };
}
