import fs from "node:fs/promises";
import path from "node:path";
import { root as fsRoot, FsSafeError } from "../infra/fs-safe.js";
import { createFsAccessError } from "./agent-tools.read.operations.js";
import { writeHostFile, type HostFileMutationPreparer } from "./host-file-write.js";
import {
  type MemoryWriteProvenanceObserver,
  withMemoryWriteProvenance,
} from "./memory-write-provenance.js";
import { toRelativeWorkspacePath } from "./path-policy.js";
import { expandOsHomePrefix } from "./sessions/tools/path-utils.js";
import {
  prepareWorkspaceToolRoot,
  toCanonicalRelativeWorkspacePath,
  writeHostWorkspaceFile,
} from "./workspace-file-ops.js";
import { validateWorkspaceFilesystemEvidence } from "./workspace-state-guard.js";
import { resolveHostRootAsync } from "./workspace-write-scope.js";

export type HostWorkspaceMutationOptions = {
  containmentRoot?: string;
  workspaceOnly?: boolean;
  strictWorkspaceRoot?: boolean;
  abortSignal?: AbortSignal;
  memoryWriteProvenance?: MemoryWriteProvenanceObserver;
  prepareHostFileMutation?: HostFileMutationPreparer;
};

function resolveHostPath(filePath: string): string {
  return path.resolve(expandOsHomePrefix(filePath));
}

async function statHostFile(absolutePath: string) {
  try {
    const stat = await fs.stat(absolutePath);
    return {
      type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    } as const;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function createHostMutationOperations(root: string, options?: HostWorkspaceMutationOptions) {
  const workspaceOnly = options?.workspaceOnly ?? false;

  if (!workspaceOnly) {
    // When workspaceOnly is false, allow writes anywhere on the host
    return withMemoryWriteProvenance(
      {
        writeFile: (filePath: string, content: string) =>
          writeHostFile(filePath, content, options?.abortSignal, options?.prepareHostFileMutation),
        readFile: async (absolutePath: string) => fs.readFile(resolveHostPath(absolutePath)),
        statFile: (absolutePath: string) => statHostFile(resolveHostPath(absolutePath)),
        access: async (absolutePath: string) => {
          await fs.access(resolveHostPath(absolutePath));
        },
      } as const,
      options?.memoryWriteProvenance,
    );
  }

  // When workspaceOnly is true, enforce workspace boundary. Resolve the fs-safe
  // root lazily on first use: constructing the tool (e.g. doctor projecting tool
  // schemas) must not open an fs handle, and a missing workspace dir must not
  // orphan a rejecting promise as "Unhandled promise rejection: root dir not found".
  const roots = new Map<string, ReturnType<typeof prepareWorkspaceToolRoot>>();
  const getRoot = (selectedRoot: string) => {
    let pending = roots.get(selectedRoot);
    if (!pending) {
      pending = prepareWorkspaceToolRoot(selectedRoot).catch((error: unknown) => {
        roots.delete(selectedRoot);
        throw error;
      });
      roots.set(selectedRoot, pending);
    }
    return pending;
  };
  const openReadRoot = async (selectedRoot: string) => {
    const prepared = await getRoot(selectedRoot);
    const handle = await fsRoot(prepared.canonical);
    await validateWorkspaceFilesystemEvidence(prepared);
    return handle;
  };
  return withMemoryWriteProvenance(
    {
      writeFile: (absolutePath: string, content: string) =>
        writeHostWorkspaceFile(
          root,
          getRoot,
          absolutePath,
          content,
          options?.abortSignal,
          options?.prepareHostFileMutation,
          options?.strictWorkspaceRoot,
        ),
      readFile: async (absolutePath: string) => {
        // Reads retain the workspace contract of following only symlink parents.
        const selectedRoot = await resolveHostRootAsync(
          root,
          absolutePath,
          options?.strictWorkspaceRoot,
        );
        const relative = await toCanonicalRelativeWorkspacePath(selectedRoot, absolutePath);
        const rootHandle = await openReadRoot(selectedRoot);
        return (await rootHandle.read(path.resolve(rootHandle.rootReal, relative))).buffer;
      },
      statFile: async (absolutePath: string) => {
        const selectedRoot = await resolveHostRootAsync(
          root,
          absolutePath,
          options?.strictWorkspaceRoot,
        );
        const relative = toRelativeWorkspacePath(selectedRoot, absolutePath);
        return statHostFile(path.resolve(selectedRoot, relative));
      },
      access: async (absolutePath: string) => {
        const selectedRoot = await resolveHostRootAsync(
          root,
          absolutePath,
          options?.strictWorkspaceRoot,
        );
        let relative: string;
        try {
          // Canonicalized like readFile so in-workspace symlink parents pass.
          relative = await toCanonicalRelativeWorkspacePath(selectedRoot, absolutePath);
        } catch {
          // Path escapes workspace root.  Don't throw here – the upstream
          // library replaces any `access` error with a misleading "File not
          // found" message.  By returning silently the subsequent `readFile`
          // call will throw the same "Path escapes workspace root" error
          // through a code-path that propagates the original message.
          return;
        }
        try {
          const rootHandle = await openReadRoot(selectedRoot);
          const opened = await rootHandle.open(path.resolve(rootHandle.rootReal, relative));
          await opened.handle.close().catch(() => {});
        } catch (error) {
          if (error instanceof FsSafeError && error.code === "not-found") {
            throw createFsAccessError("ENOENT", absolutePath);
          }
          if (error instanceof FsSafeError && error.code === "outside-workspace") {
            // Don't throw here – see the comment above about the upstream
            // library swallowing access errors as "File not found".
            return;
          }
          throw error;
        }
      },
    } as const,
    options?.memoryWriteProvenance,
  );
}
