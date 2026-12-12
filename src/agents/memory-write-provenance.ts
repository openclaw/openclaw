import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError, readErrorCause } from "../infra/errors.js";
import { resolveFilesystemPathPair } from "../infra/fs-safe-filesystem-worker.js";
import { logWarn } from "../logger.js";
import {
  clearMemoryArtifactProvenance,
  normalizeMemoryArtifactRelativePath,
  recordMemoryArtifactWriteProvenance,
  reserveMemoryArtifactWriteProvenance,
} from "../memory/memory-artifact-provenance.js";

export type MemoryWriteProvenanceObserver = {
  classifies: (absolutePath: string) => Promise<boolean>;
  write: (params: {
    absolutePath: string;
    contentBefore: string;
    contentAfter: string;
    commit: () => Promise<void>;
  }) => Promise<void>;
  remove: (params: {
    absolutePath: string;
    contentBefore: string;
    commit: () => Promise<void>;
  }) => Promise<void>;
};

type ProvenanceWriteOperations = {
  readFile: (absolutePath: string, signal?: AbortSignal) => Promise<Buffer | string>;
  writeFile: (absolutePath: string, content: string, signal?: AbortSignal) => Promise<void>;
  remove?: (absolutePath: string) => Promise<void>;
};

export function withMemoryWriteProvenance<T extends ProvenanceWriteOperations>(
  operations: T,
  observer: MemoryWriteProvenanceObserver | undefined,
): T {
  if (!observer) {
    return operations;
  }
  const readContentBefore = (absolutePath: string, signal?: AbortSignal) =>
    operations
      .readFile(absolutePath, signal)
      .then((value) => (Buffer.isBuffer(value) ? value.toString("utf8") : value))
      .catch((error: unknown) => {
        if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
          throw error;
        }
        return "";
      });
  const remove = operations.remove;
  return {
    ...operations,
    writeFile: async (absolutePath: string, content: string, signal?: AbortSignal) => {
      const commit = () => {
        signal?.throwIfAborted();
        return operations.writeFile(absolutePath, content, signal);
      };
      if (!(await observer.classifies(absolutePath))) {
        await commit();
        return;
      }
      await observer.write({
        absolutePath,
        contentBefore: await readContentBefore(absolutePath, signal),
        contentAfter: content,
        commit,
      });
    },
    ...(remove
      ? {
          remove: async (absolutePath: string) => {
            const commit = () => remove(absolutePath);
            if (!(await observer.classifies(absolutePath))) {
              await commit();
              return;
            }
            await observer.remove({
              absolutePath,
              contentBefore: await readContentBefore(absolutePath),
              commit,
            });
          },
        }
      : {}),
  } as T;
}

function resolveMemoryRelativePath(root: string, absolutePath: string): string | undefined {
  const relativePath = path.relative(root, absolutePath);
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    return undefined;
  }
  return normalizeMemoryArtifactRelativePath(relativePath.replaceAll(path.sep, "/"));
}

export function createMemoryWriteProvenanceObserver(params: {
  mutationRoot: string;
  workspaceDir: string;
  resolveHostPath?: (filePath: string) => string | undefined | Promise<string | undefined>;
  resolveOriginClass: () => "agent" | "untrusted";
  sessionId?: string;
  sessionKey?: string;
  now?: () => number;
}): MemoryWriteProvenanceObserver {
  const now = params.now ?? Date.now;
  const resolveHostPath = params.resolveHostPath;
  const resolveAddress = async (absolutePath: string) => {
    const [mutationRoot, hostPath] = resolveHostPath
      ? await Promise.all([resolveHostPath(params.mutationRoot), resolveHostPath(absolutePath)])
      : [params.mutationRoot, absolutePath];
    if (mutationRoot === undefined || hostPath === undefined) {
      return undefined;
    }
    const [root, target] = await resolveFilesystemPathPair([mutationRoot, hostPath]);
    const relativePath = resolveMemoryRelativePath(root, target);
    return relativePath
      ? {
          relativePath,
          hostPath: target,
          workspaceDir: resolveHostPath ? root : params.workspaceDir,
        }
      : undefined;
  };
  const readHostContent = async (hostPath: string) => {
    try {
      return await fs.readFile(hostPath);
    } catch (error) {
      if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
        throw error;
      }
      return undefined;
    }
  };
  return {
    classifies: async (absolutePath) => (await resolveAddress(absolutePath)) !== undefined,
    write: async ({ absolutePath, contentBefore, contentAfter, commit }) => {
      const address = await resolveAddress(absolutePath);
      if (!address) {
        await commit();
        return;
      }
      const { relativePath } = address;
      if (resolveHostPath) {
        const before = await readHostContent(address.hostPath);
        const reservation = await reserveMemoryArtifactWriteProvenance({
          workspaceDir: address.workspaceDir,
          relativePath,
          contentBefore: before ?? new Uint8Array(),
          contentAfter,
          originClass: params.resolveOriginClass(),
          observedAt: now(),
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
        });
        try {
          await commit();
        } finally {
          const after = await readHostContent(address.hostPath);
          if (after && !before?.equals(after)) {
            await reservation?.commit(after);
          } else {
            await reservation?.rollback();
          }
        }
        return;
      }
      const rollback = await recordMemoryArtifactWriteProvenance({
        workspaceDir: address.workspaceDir,
        relativePath,
        contentBefore,
        contentAfter,
        originClass: params.resolveOriginClass(),
        observedAt: now(),
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
      });
      try {
        await commit();
      } catch (error) {
        try {
          await rollback?.();
        } catch (rollbackError) {
          throw new Error(
            `File write failed and memory provenance rollback also failed: ${String(error)}`,
            { cause: rollbackError },
          );
        }
        throw error;
      }
    },
    remove: async ({ absolutePath, contentBefore, commit }) => {
      const address = await resolveAddress(absolutePath);
      if (!address) {
        await commit();
        return;
      }
      const before = resolveHostPath ? await readHostContent(address.hostPath) : contentBefore;
      let committed = false;
      try {
        await commit();
        committed = true;
      } finally {
        const removed = resolveHostPath
          ? before !== undefined && (await readHostContent(address.hostPath)) === undefined
          : committed;
        if (removed && before !== undefined) {
          const { relativePath } = address;
          try {
            await clearMemoryArtifactProvenance({
              workspaceDir: address.workspaceDir,
              relativePath,
              contentBefore: before,
            });
          } catch (error) {
            logWarn(`memory provenance cleanup failed for ${relativePath}: ${String(error)}`);
          }
        }
      }
    },
  };
}
