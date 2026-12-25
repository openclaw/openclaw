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
): (indexedPath: string, size?: number) => boolean {
  const extras = normalizeExtraMemoryPathEntries(workspaceDir, settings.extraPaths);
  const rootFiles = ["MEMORY.md", "USER.md"].map((name) => path.resolve(workspaceDir, name));
  const memoryDir = path.resolve(workspaceDir, "memory");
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
      if (
        excluded(current) ||
        (current !== file && path.basename(current) === ".openclaw-repair")
      ) {
        return false;
      }
    }
    return !excluded(root);
  };
  return (indexedPath, size) => {
    const file = path.resolve(workspaceDir, indexedPath);
    const markdown = file.endsWith(".md");
    if (
      markdown &&
      (rootFiles.some((root) => isRoot(root, file) && reaches(root, file)) ||
        reaches(memoryDir, file))
    ) {
      return true;
    }
    const explicitMarkdown =
      markdown || (process.platform === "win32" && file.toLowerCase().endsWith(".md"));
    const media = !markdown && classifyMemoryMultimodalPath(file, settings.multimodal) !== null;
    const admitted = (entry: (typeof extras)[number]) =>
      markdown ||
      (explicitMarkdown && isRoot(entry.path, file)) ||
      (media && !((size ?? 0) > settings.multimodal.maxFileBytes));
    return extras.some(
      (entry) =>
        admitted(entry) && matchesExtraMemoryPathEntry(entry, file) && reaches(entry.path, file),
    );
  };
}
