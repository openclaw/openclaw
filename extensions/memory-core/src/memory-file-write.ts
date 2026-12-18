import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { sameFileIdentity, writeFileWindowFully } from "openclaw/plugin-sdk/file-access-runtime";
import type { MemoryWorkspaceFiles } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { sha256Hex as hashMemoryContent } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  readRegularFile,
  replaceFileAtomic,
  statRegularFile,
} from "openclaw/plugin-sdk/security-runtime";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";

type MemoryFileCommit = Parameters<
  NonNullable<MemoryWorkspaceFiles["maintenance"]>["commitContent"]
>[0];

export function extractPromotionKeys(content: string): string[] {
  return [...content.matchAll(/<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->/giu)]
    .map((match) => match[1]?.trim())
    .filter((key): key is string => Boolean(key));
}

class MemoryWriteConflictError extends Error {
  constructor(message = "Memory file changed during the write") {
    super(message);
    this.name = "MemoryWriteConflictError";
  }
}

class MemoryAtomicPublicationError extends Error {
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
      `Memory write cannot use a symlinked ${name}. Preserve the target's contents, replace the workspace link with a regular ${name}, and retry.`,
    );
  }
  if (stat && !stat.isFile()) {
    throw new Error(`Memory write requires a regular file: ${filePath}`);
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

function isAtomicReplacePermissionError(error: unknown): boolean {
  const code = extractErrorCode(error);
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
      return await files.commitContent(request, captureMemoryMutationAuthority());
    } catch (error) {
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
    await fs.unlink(params.filePath);
    return;
  }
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
      mode: 0o600,
      preserveExistingMode: true,
      tempPrefix: params.tempPrefix,
      syncTempFile: true,
      syncParentDir: true,
      throwOnCleanupError: true,
      beforeRename: async () => {
        captureMemoryMutationAuthority()?.();
        await assertMemoryFileEntry(params.filePath);
        if (
          params.expectedHash &&
          hashMemoryContent(await readMemoryContent(params.filePath)) !== params.expectedHash
        ) {
          throw new MemoryWriteConflictError(params.conflictMessage);
        }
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
                try {
                  if (hashMemoryContent(await readMemoryContent(String(to))) === expectedHash) {
                    publication.state = "unchanged-after-rejection";
                  }
                } catch {}
              }
              throw error;
            }
            publication.state = "committed";
          },
        },
      },
    });
  } catch (error) {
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
