import syncFs from "node:fs";
import path from "node:path";
import { openRootFile, readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { retryAsync } from "../infra/retry.js";
import { encodeNativeWorkerFailure } from "../infra/worker-native-error.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { MAX_IDENTITY_FILE_BYTES, omitIdentityAvatarDataUrls } from "./identity-file.js";
import {
  DEFAULT_IDENTITY_FILENAME,
  type WorkspaceBootstrapFile,
} from "./workspace-bootstrap-policy.js";
import type {
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceGuardedReadResult,
} from "./workspace-filesystem.types.js";

export const MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES = 2 * 1024 * 1024;

export function workspaceBootstrapFileMaxBytes(name: string): number {
  return name === DEFAULT_IDENTITY_FILENAME
    ? MAX_IDENTITY_FILE_BYTES
    : MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES;
}

export async function readWorkspaceBootstrapFile(fd: number, name: string): Promise<string> {
  return (await readFileDescriptorBounded(fd, workspaceBootstrapFileMaxBytes(name))).toString(
    "utf-8",
  );
}

export function isUnreadableWorkspaceBootstrapFile(file: WorkspaceBootstrapFile): boolean {
  return !file.missing && file.content?.startsWith("[UNREADABLE: ") === true;
}

export type WorkspaceFileRead = {
  filePath: string;
  workspaceDir: string;
  rejectAliases?: boolean;
};

const TRANSIENT_WORKSPACE_READ_CODES = new Set(["EAGAIN", "EWOULDBLOCK", "EINTR"]);
const TRANSIENT_WORKSPACE_READ_ERRNOS = new Set([-11, -4]);
const TRANSIENT_WORKSPACE_READ_MESSAGE = /Unknown system error -(?:11|4)\b/i;

export function retryWorkspaceRead<T>(operation: () => Promise<T>): Promise<T> {
  return retryAsync(operation, {
    attempts: 3,
    minDelayMs: 50,
    maxDelayMs: 50,
    shouldRetry: (error) => isTransientWorkspaceReadError(error),
  });
}

export async function executeWorkspaceFilesystemRead(
  command: WorkspaceFilesystemReadCommand,
): Promise<WorkspaceFilesystemReadReply> {
  const results = await settleCurrentReadPreparations(
    command.filePaths.map(
      async (filePath): Promise<WorkspaceFilesystemReadReply["results"][number]> => {
        const result = await readLocalWorkspaceFileWithGuards({
          workspaceDir: command.workspaceDir,
          filePath,
          rejectAliases: command.rejectAliases,
        });
        if (result.ok) {
          return result;
        }
        return {
          ok: false,
          reason: result.reason,
          ...(result.error === undefined ? {} : { error: encodeNativeWorkerFailure(result.error) }),
          ...(result.error instanceof FsSafeError
            ? { fsCode: result.error.code, details: result.error.details }
            : {}),
        };
      },
    ),
  );
  return { type: "workspace-read", results };
}

export async function readLocalWorkspaceFileWithGuards(
  params: WorkspaceFileRead,
): Promise<WorkspaceGuardedReadResult> {
  try {
    return await retryWorkspaceRead(async () => {
      const opened = await openRootFile({
        absolutePath: params.filePath,
        rootPath: params.workspaceDir,
        boundaryLabel: "workspace root",
        symlinks: params.rejectAliases ? "reject" : "follow-parents-within-root",
      });
      if (!opened.ok) {
        if (isTransientWorkspaceReadError(opened.error)) {
          throw opened.error;
        }
        return opened;
      }

      const sourceIdentity = [opened.path, opened.exactIdentity] as const;
      try {
        const content = await readWorkspaceBootstrapFile(opened.fd, path.basename(params.filePath));
        return {
          ok: true,
          content: projectWorkspaceBootstrapForPrompt(params.filePath, content),
          sourceIdentity,
        };
      } finally {
        syncFs.closeSync(opened.fd);
      }
    });
  } catch (error) {
    return { ok: false, reason: error instanceof RangeError ? "validation" : "io", error };
  }
}

export function projectWorkspaceBootstrapForPrompt(filePath: string, content: string): string {
  return path.basename(filePath) === DEFAULT_IDENTITY_FILENAME
    ? omitIdentityAvatarDataUrls(content)
    : content;
}

function isTransientWorkspaceReadError(error: unknown): boolean {
  if (error && typeof error === "object") {
    if (
      "code" in error &&
      typeof error.code === "string" &&
      TRANSIENT_WORKSPACE_READ_CODES.has(error.code)
    ) {
      return true;
    }
    if (
      "errno" in error &&
      typeof error.errno === "number" &&
      TRANSIENT_WORKSPACE_READ_ERRNOS.has(error.errno)
    ) {
      return true;
    }
  }
  return error instanceof Error && TRANSIENT_WORKSPACE_READ_MESSAGE.test(error.message);
}
