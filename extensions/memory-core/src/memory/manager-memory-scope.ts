import path from "node:path";
import {
  isPathInside,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  classifyMemoryMultimodalPath,
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
  shouldSkipMemorySearchPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-fs";

export function createMemoryScopeMatcher(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
}): (indexedPath: string, size?: number) => boolean {
  const { workspaceDir, settings } = params;
  const { multimodal, excludePaths } = settings;
  const memoryDir = path.join(workspaceDir, "memory");
  const rootFiles = new Set(["MEMORY.md", "USER.md"].map((name) => path.join(workspaceDir, name)));
  const legacyRootFile = path.join(workspaceDir, "memory.md");
  const entries = normalizeExtraMemoryPathEntries(workspaceDir, settings.extraPaths);
  const markdown = (absPath: string) =>
    absPath.endsWith(".md") ||
    (process.platform === "win32" && absPath.toLowerCase().endsWith(".md"));
  const skipped = (absPath: string) =>
    absPath === legacyRootFile ||
    shouldSkipMemorySearchPath({ workspaceDir, absPath, excludePaths });
  const reachable = (root: string, absPath: string) => {
    if (absPath === root || !isPathInside(root, absPath) || skipped(root)) {
      return false;
    }
    let dir = root;
    return path
      .relative(root, path.dirname(absPath))
      .split(path.sep)
      .filter(Boolean)
      .every((name) => {
        dir = path.join(dir, name);
        return name !== ".openclaw-repair" && !skipped(dir);
      });
  };
  const inScope = (absPath: string) => {
    if (skipped(absPath)) {
      return false;
    }
    if (rootFiles.has(absPath)) {
      return true;
    }
    if (reachable(memoryDir, absPath) && absPath.endsWith(".md")) {
      return true;
    }
    const indexable = absPath.endsWith(".md") || classifyMemoryMultimodalPath(absPath, multimodal);
    return entries.some((entry) =>
      isPathInside(entry.path, absPath) && isPathInside(absPath, entry.path)
        ? markdown(absPath) || indexable
        : indexable &&
          reachable(entry.path, absPath) &&
          matchesExtraMemoryPathEntry(entry, absPath),
    );
  };
  return (indexedPath, size) => {
    const absPath = path.resolve(workspaceDir, indexedPath);
    return (
      inScope(absPath) &&
      !(classifyMemoryMultimodalPath(absPath, multimodal) && (size ?? 0) > multimodal.maxFileBytes)
    );
  };
}
