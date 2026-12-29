import path from "node:path";
import { resolveFilesystemPathPair } from "../infra/fs-safe-filesystem-worker.js";
import { normalizeMemoryArtifactRelativePath } from "../memory/memory-artifact-path.js";
import { PRIVATE_SESSION_MEMORY_WRITE_REFUSAL } from "../plugins/memory-audience.js";

export type FileWriteGuard = (absolutePath: string) => Promise<void>;

type MemoryFileScope = {
  root: string;
  resolvePath?: (filePath: string) => Promise<string>;
};

export async function isMemoryFilePath(
  { root, resolvePath }: MemoryFileScope,
  absolutePath: string,
): Promise<boolean> {
  const [realRoot, realPath] = resolvePath
    ? await Promise.all([resolvePath(root), resolvePath(absolutePath)])
    : await resolveFilesystemPathPair([root, absolutePath]);
  const relativePath = path.relative(realRoot, realPath);
  const caseFoldedPath = relativePath
    .replaceAll(path.sep, "/")
    .toLowerCase()
    .replace(/(^|\/)user\.md$/, "$1USER.md");
  return (
    !path.isAbsolute(relativePath) &&
    (normalizeMemoryArtifactRelativePath(caseFoldedPath) !== undefined ||
      /^memory\/.+\.md$/.test(caseFoldedPath))
  );
}

export function createPrivateMemoryWriteGuard(scope: MemoryFileScope): FileWriteGuard {
  return async (absolutePath) => {
    if (await isMemoryFilePath(scope, absolutePath)) {
      throw new Error(PRIVATE_SESSION_MEMORY_WRITE_REFUSAL);
    }
  };
}

export function withFileWriteGuard<
  T extends {
    writeFile: (absolutePath: string, content: string, signal?: AbortSignal) => Promise<void>;
  },
>(operations: T, guard: FileWriteGuard | undefined): T {
  if (!guard) {
    return operations;
  }
  return {
    ...operations,
    writeFile: async (absolutePath: string, content: string, signal?: AbortSignal) => {
      await guard(absolutePath);
      await operations.writeFile(absolutePath, content, signal);
    },
  };
}
