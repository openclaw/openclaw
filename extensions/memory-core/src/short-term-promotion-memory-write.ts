import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  resolvePathPrefixSync,
  writeFileWindowFully,
} from "openclaw/plugin-sdk/file-access-runtime";
import type { MemoryWorkspaceFiles } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { sha256Hex as hashMemoryContent } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  readRegularFile,
  replaceFileAtomic,
  statRegularFile,
} from "openclaw/plugin-sdk/security-runtime";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";
import { resolveWorkspaceCreationMode } from "./workspace-file-mode.js";

type MemoryFileCommit = Parameters<
  NonNullable<MemoryWorkspaceFiles["maintenance"]>["commitContent"]
>[0];

export function buildPromotionMarker(candidateKey: string): string {
  return `<!-- openclaw-memory-promotion:${candidateKey} -->`;
}

export function extractPromotionKeys(content: string): string[] {
  // Source paths can contain spaces; the comment boundary terminates a key.
  return [...content.matchAll(/<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->/giu)]
    .map((match) => match[1]?.trim())
    .filter((key): key is string => Boolean(key));
}

export class MemoryWriteConflictError extends Error {
  constructor(message = "MEMORY.md changed before the dreaming write could commit") {
    super(message);
    this.name = "MemoryWriteConflictError";
  }
}

export class MemoryAtomicPublicationError extends Error {
  readonly code: ReturnType<typeof extractErrorCode>;

  constructor(
    readonly publication: "uncertain" | "committed",
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = cause instanceof Error ? cause.name : "Error";
    this.code = extractErrorCode(cause);
  }
}

export async function resolveMemoryWritePath(
  filePath: string,
  workspaceDir?: string,
): Promise<string> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.resolveWritePath(filePath);
  }
  if (workspaceDir) {
    const workspacePath = await resolveLocalMemoryWritePath(workspaceDir);
    if (path.resolve(filePath) === path.resolve(workspaceDir)) {
      return workspacePath;
    }
    if (path.resolve(filePath) !== path.join(path.resolve(workspaceDir), "MEMORY.md")) {
      throw new Error("Memory promotion must write to the workspace's MEMORY.md.");
    }
    const writePath = path.join(workspacePath, "MEMORY.md");
    await assertMemoryFileEntry(writePath);
    return writePath;
  }
  // Remote maintenance resolves paths in its own admitted filesystem.
  return await resolveLocalMemoryWritePath(filePath);
}

async function resolveLocalMemoryWritePath(filePath: string): Promise<string> {
  // Keep existing-file lookups asynchronous where realpath preserves physical traversal.
  if (!process.versions.bun || process.platform === "win32") {
    try {
      return await fs.realpath(filePath);
    } catch (error) {
      if (extractErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
  const { existingPath, unresolvedSegments } = resolvePathPrefixSync(filePath);
  if (unresolvedSegments.length === 0) {
    return existingPath;
  }
  // Only the leaf may be missing; retain unresolved dots and trailing separators.
  if (unresolvedSegments.length !== 1) {
    throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${filePath}'`), {
      code: "ENOENT",
      path: filePath,
      syscall: "realpath",
    });
  }
  return path.join(existingPath, unresolvedSegments[0]!);
}

async function assertMemoryFileEntry(filePath: string): Promise<void> {
  const stat = await fs.lstat(filePath).catch((error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (stat?.isSymbolicLink()) {
    const name = path.basename(filePath);
    throw new Error(
      `Memory promotion cannot use a symlinked ${name}. Preserve the target's contents, replace the workspace link with a regular ${name}, and retry.`,
    );
  }
  if (stat && !stat.isFile()) {
    throw new Error(`Memory promotion requires a regular file: ${filePath}`);
  }
}

export async function readMemoryContent(filePath: string, workspaceDir?: string): Promise<string> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  const bytes = await (
    files ? files.readFile(filePath) : readRegularFile({ filePath }).then((result) => result.buffer)
  ).catch((error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (bytes === null) {
    return "";
  }
  return decodeMemoryContent(bytes, filePath);
}

function decodeMemoryContent(bytes: Buffer, filePath: string): string {
  if (!isUtf8(bytes)) {
    throw new Error(
      `Memory file is not valid UTF-8: ${filePath}. The file was left unchanged; convert a copy to UTF-8 before retrying.`,
    );
  }
  return bytes.toString("utf8");
}

export function isAtomicReplacePermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM" || code === "EEXIST" || code === "EROFS";
}

async function writeExistingMemoryInPlace(params: {
  filePath: string;
  expectedContent: string;
  content: string;
  conflictMessage?: string;
}): Promise<boolean> {
  const before = await statRegularFile(params.filePath);
  if (before.missing) {
    return false;
  }
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      params.filePath,
      constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  let mutationStarted = false;
  try {
    const opened = await handle.stat({ bigint: true });
    const current = await fs.lstat(params.filePath, { bigint: true });
    if (
      !opened.isFile() ||
      !current.isFile() ||
      !sameFileIdentity(before, opened) ||
      !sameFileIdentity(opened, current) ||
      decodeMemoryContent(await handle.readFile(), params.filePath) !== params.expectedContent
    ) {
      throw new MemoryWriteConflictError(params.conflictMessage);
    }
    // Reads and all write/restore effects use the same admitted descriptor.
    mutationStarted = true;
    await writeFileWindowFully(handle, Buffer.from(params.content, "utf-8"), 0);
    await handle.truncate(Buffer.byteLength(params.content));
    await handle.sync();
    return true;
  } catch (error) {
    if (!mutationStarted) {
      throw error;
    }
    const original = Buffer.from(params.expectedContent, "utf-8");
    try {
      await writeFileWindowFully(handle, original, 0);
      await handle.truncate(original.length);
      await handle.sync();
    } catch (restoreError) {
      throw new Error(
        `${path.basename(params.filePath)} in-place write failed and restoring the original content also failed`,
        { cause: restoreError },
      );
    }
    throw error;
  } finally {
    await handle.close();
  }
}

export { hashMemoryContent };

export async function commitMemoryContent(
  params: MemoryFileCommit & { workspaceDir?: string },
): Promise<void> {
  const files = params.workspaceDir
    ? getMemoryWorkspaceMaintenance(params.workspaceDir)
    : undefined;
  if (files) {
    const { workspaceDir: _workspaceDir, ...request } = params;
    try {
      return await files.commitContent(request);
    } catch (error) {
      // Preserve the native caller's conflict and publication handling across IPC.
      if (error instanceof Error && error.name === "MemoryWriteConflictError") {
        throw new MemoryWriteConflictError(error.message);
      }
      if (
        error &&
        typeof error === "object" &&
        "publication" in error &&
        (error.publication === "uncertain" || error.publication === "committed")
      ) {
        throw new MemoryAtomicPublicationError(error.publication, error);
      }
      throw error;
    }
  }
  await assertMemoryFileEntry(params.filePath);
  if (params.content === null) {
    if ((await readMemoryContent(params.filePath)) !== params.expectedContent) {
      throw new MemoryWriteConflictError(params.conflictMessage);
    }
    // Unlink is atomic; the preimage check preserves external edits made after planning.
    await fs.unlink(params.filePath);
    return;
  }
  const mode = resolveWorkspaceCreationMode(params.workspaceFileMode);
  const expectedHash = params.expectedHash;
  const replacementContent = params.content;
  const publication: {
    state: "unattempted" | "unchanged-after-rejection" | "uncertain" | "committed";
  } = { state: "unattempted" };
  try {
    await replaceFileAtomic({
      filePath: params.filePath,
      content: params.content,
      dirMode: "preserve",
      mode,
      preserveExistingMode: true,
      tempPrefix: params.tempPrefix,
      syncTempFile: true,
      syncParentDir: true,
      throwOnCleanupError: true,
      beforeRename: async () => {
        await assertMemoryFileEntry(params.filePath);
        if (
          params.expectedHash &&
          hashMemoryContent(await readMemoryContent(params.filePath)) !== params.expectedHash
        ) {
          throw new MemoryWriteConflictError(params.conflictMessage);
        }
        // OpenClaw writers are serialized. The recoverable preimage covers the
        // accepted race with external editors between this check and rename.
      },
      fileSystem: {
        promises: {
          ...fs,
          rename: async (from, to) => {
            publication.state = "uncertain";
            try {
              await fs.rename(from, to);
            } catch (error) {
              if (
                isAtomicReplacePermissionError(error) &&
                expectedHash &&
                hashMemoryContent(replacementContent) !== expectedHash
              ) {
                // Errno alone proves no outcome. Reconcile this rejected rename's target.
                try {
                  if (hashMemoryContent(await readMemoryContent(String(to))) === expectedHash) {
                    publication.state = "unchanged-after-rejection";
                  }
                } catch {
                  // An unavailable preimage leaves the dispatched mutation uncertain.
                }
              }
              throw error;
            }
            publication.state = "committed";
          },
        },
      },
    });
  } catch (error) {
    // Append-only promotion retains the shipped writable-file fallback when
    // directory ACLs block temp-file replacement; consolidation never uses it.
    if (
      !params.allowInPlaceFallback ||
      params.expectedContent === undefined ||
      !isAtomicReplacePermissionError(error) ||
      !(await writeExistingMemoryInPlace({
        filePath: params.filePath,
        expectedContent: params.expectedContent,
        content: params.content,
        conflictMessage: params.conflictMessage,
      }))
    ) {
      if (publication.state === "uncertain" || publication.state === "committed") {
        throw new MemoryAtomicPublicationError(publication.state, error);
      }
      throw error;
    }
  }
}
