import path from "node:path";
import { isPathInside } from "openclaw/plugin-sdk/file-access-runtime";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  classifyMemoryMultimodalPath,
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
  shouldSkipMemorySearchPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-fs";

export function createMemoryScopeMatcher(
  workspaceDir: string,
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  },
): (indexedPath: string) => boolean {
  const extras = normalizeExtraMemoryPathEntries(workspaceDir, settings.extraPaths);
  const coreRoots = ["MEMORY.md", "USER.md", "memory"].map((name) =>
    path.resolve(workspaceDir, name),
  );
  const excluded = (absPath: string) =>
    shouldSkipMemorySearchPath({ workspaceDir, absPath, excludePaths: settings.excludePaths });
  const isRoot = (root: string, file: string) => path.relative(root, file) === "";
  const reaches = (root: string, file: string): boolean => {
    if (!isRoot(root, file) && !isPathInside(root, file)) {
      return false;
    }
    for (
      let current = file;
      !isRoot(root, current) && isPathInside(root, current);
      current = path.dirname(current)
    ) {
      if (excluded(current)) {
        return false;
      }
    }
    return !excluded(root);
  };
  return (indexedPath) => {
    const file = path.resolve(workspaceDir, indexedPath);
    const markdown = path.extname(file).toLowerCase() === ".md";
    if (markdown && coreRoots.some((root) => reaches(root, file))) {
      return true;
    }
    return (
      (markdown || classifyMemoryMultimodalPath(file, settings.multimodal) !== null) &&
      extras.some((entry) => matchesExtraMemoryPathEntry(entry, file) && reaches(entry.path, file))
    );
  };
}
