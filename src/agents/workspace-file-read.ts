import syncFs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isRootFileMissingFailure, openRootFile } from "../infra/boundary-file-read.js";
import { hasErrnoCode } from "../infra/errno.js";
import { runFsSafeFilesystemTask } from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { retryAsync } from "../infra/retry.js";
import {
  decodeNativeWorkerFailure,
  encodeNativeWorkerFailure,
} from "../infra/worker-native-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readWorkspaceEntryNames } from "../memory/root-memory-files.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { omitIdentityAvatarDataUrls } from "./identity-file.js";
import { getAgentWorkspaceAccess } from "./workspace-access.js";
import {
  DEFAULT_IDENTITY_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_USER_FILENAME,
  WORKSPACE_BOOTSTRAP_FILENAMES,
  type WorkspaceBootstrapFile,
  type WorkspaceBootstrapFileName,
} from "./workspace-bootstrap-policy.js";
import {
  readWorkspaceBootstrapFile,
  workspaceBootstrapFileMaxBytes,
} from "./workspace-bootstrap-read.js";
import type {
  WorkspaceFileSourceIdentity,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceGuardedReadResult,
} from "./workspace-filesystem.types.js";

const workspaceLogger = createSubsystemLogger("workspace");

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

const workspaceFileSourceIdentities = new WeakMap<object, WorkspaceFileSourceIdentity>();

export function createLoadedWorkspaceBootstrapFile(
  name: WorkspaceBootstrapFile["name"],
  filePath: string,
  loaded: Extract<WorkspaceGuardedReadResult, { ok: true }>,
  personalUser?: true,
): WorkspaceBootstrapFile {
  const file: WorkspaceBootstrapFile = {
    name,
    path: filePath,
    content: loaded.content,
    missing: false,
    ...(personalUser ? { personalUser } : {}),
  };
  workspaceFileSourceIdentities.set(file, loaded.sourceIdentity);
  return file;
}

export function getWorkspaceFileSourceRelativePath(file: object): string | undefined {
  return workspaceFileSourceIdentities.get(file)?.[2];
}

export function workspaceFilesShareSourceIdentity(left: object, right: object): boolean {
  const leftIdentity = workspaceFileSourceIdentities.get(left);
  const rightIdentity = workspaceFileSourceIdentities.get(right);
  if (!leftIdentity || !rightIdentity) {
    return false;
  }
  return (
    leftIdentity[0] === rightIdentity[0] ||
    (leftIdentity[1] !== undefined &&
      rightIdentity[1] !== undefined &&
      sameFileIdentity(leftIdentity[1], rightIdentity[1]))
  );
}

type WorkspaceFileRead = {
  filePath: string;
  workspaceDir: string;
  rejectAliases?: boolean;
};

export async function readWorkspaceFileWithGuards(
  params: WorkspaceFileRead,
): Promise<WorkspaceGuardedReadResult> {
  const access = getAgentWorkspaceAccess(params.workspaceDir);
  if (access) {
    if (!access.bridge.readFileWithSource) {
      throw new Error("Workspace bootstrap source identity is unavailable");
    }
    const filePath = path.relative(params.workspaceDir, params.filePath);
    const maxBytes = workspaceBootstrapFileMaxBytes(path.basename(filePath));
    const assertCurrent = () => {
      if (getAgentWorkspaceAccess(params.workspaceDir) !== access) {
        throw new Error("Workspace access changed while loading bootstrap files");
      }
    };
    try {
      const { data, canonicalPath, workspaceRelativePath } = await access.bridge.readFileWithSource(
        {
          filePath,
          maxBytes,
        },
      );
      assertCurrent();
      if (params.rejectAliases && workspaceRelativePath !== filePath.replaceAll(path.sep, "/")) {
        return { ok: false, reason: "validation" };
      }
      if (data.length > maxBytes) {
        throw new RangeError(`Workspace bootstrap file exceeds its read bound: ${filePath}`);
      }
      return {
        ok: true,
        content: projectForPrompt(filePath, data.toString("utf-8")),
        sourceIdentity: [canonicalPath, undefined, workspaceRelativePath],
      };
    } catch (error) {
      assertCurrent();
      if (hasErrnoCode(error, "ENOENT")) {
        return { ok: false, reason: "path", error };
      }
      return { ok: false, reason: error instanceof RangeError ? "validation" : "io", error };
    }
  }
  if (!isMainThread) {
    return readLocalWorkspaceFileWithGuards(params);
  }
  const [result] = await runWorkspaceFilesystemReads(
    params.workspaceDir,
    [params.filePath],
    params.rejectAliases,
  );
  return result!;
}

async function runWorkspaceFilesystemReads(
  workspaceDir: string,
  filePaths: string[],
  rejectAliases?: boolean,
): Promise<WorkspaceGuardedReadResult[]> {
  if (!filePaths.length) {
    return [];
  }
  try {
    const { results } = await runFsSafeFilesystemTask({
      type: "workspace-read",
      nativeMode: getFsSafeNativeConfig().mode,
      workspaceDir,
      filePaths,
      rejectAliases,
    });
    return results.map((result): WorkspaceGuardedReadResult => {
      if (result.ok) {
        return result;
      }
      const error =
        result.error === undefined ? undefined : decodeNativeWorkerFailure(result.error);
      return {
        ok: false,
        reason: result.reason,
        error:
          result.fsCode && error instanceof Error
            ? new FsSafeError(result.fsCode, error.message, {
                cause: error.cause,
                details: result.details,
              })
            : error,
      };
    });
  } catch (error) {
    return filePaths.map((): WorkspaceGuardedReadResult => ({
      ok: false,
      reason: error instanceof RangeError ? "validation" : "io",
      error,
    }));
  }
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
        return { ok: true, content: projectForPrompt(params.filePath, content), sourceIdentity };
      } finally {
        syncFs.closeSync(opened.fd);
      }
    });
  } catch (error) {
    return { ok: false, reason: error instanceof RangeError ? "validation" : "io", error };
  }
}

function projectForPrompt(filePath: string, content: string): string {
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

export async function loadWorkspaceBootstrapFiles(
  dir: string,
  names?: readonly WorkspaceBootstrapFileName[],
): Promise<WorkspaceBootstrapFile[]> {
  const resolvedDir = resolveUserPath(dir);
  const access = getAgentWorkspaceAccess(resolvedDir);
  const entries = WORKSPACE_BOOTSTRAP_FILENAMES.filter(
    (name) => names === undefined || names.includes(name),
  ).map((name) => ({ name, filePath: path.join(resolvedDir, name) }));

  const exactName = (name: WorkspaceBootstrapFileName) =>
    name === DEFAULT_MEMORY_FILENAME || name === DEFAULT_USER_FILENAME;
  const rootNames =
    !access && entries.some(({ name }) => exactName(name))
      ? await readWorkspaceEntryNames(resolvedDir).catch(() => undefined)
      : undefined;
  let foldedNames: Set<string> | undefined;
  const requested = entries.filter(({ name }) => {
    if (!rootNames || rootNames.includes(name)) {
      return true;
    }
    if (exactName(name)) {
      return false;
    }
    foldedNames ??= new Set(rootNames.map((file) => file.toUpperCase()));
    return foldedNames.has(name.toUpperCase());
  });
  const reads =
    isMainThread && !access && !getAgentWorkspaceAccess(resolvedDir)
      ? await runWorkspaceFilesystemReads(
          resolvedDir,
          requested.map((entry) => entry.filePath),
        )
      : await settleCurrentReadPreparations(
          requested.map(({ filePath }) =>
            readWorkspaceFileWithGuards({ filePath, workspaceDir: resolvedDir }),
          ),
        );
  const result: WorkspaceBootstrapFile[] = [];
  let nextRead = 0;
  for (const entry of entries) {
    const loaded = requested[nextRead] === entry ? reads[nextRead++] : undefined;
    if (loaded?.ok) {
      result.push(createLoadedWorkspaceBootstrapFile(entry.name, entry.filePath, loaded));
    } else if (!loaded || isRootFileMissingFailure(loaded)) {
      if (exactName(entry.name)) {
        continue;
      }
      result.push({ name: entry.name, path: entry.filePath, missing: true });
    } else {
      const fallbackReason = `workspace file could not be read (${loaded.reason})`;
      const rawReason = loaded.error instanceof Error ? loaded.error.message : fallbackReason;
      const reason = truncateUtf16Safe(
        rawReason.replaceAll(/\s+/gu, " ").trim() || fallbackReason,
        300,
      );
      workspaceLogger.warn("Workspace bootstrap file is unreadable.", {
        fileName: entry.name,
        filePath: entry.filePath,
        reason,
        consoleMessage: `Workspace bootstrap file is unreadable: file=${entry.filePath} reason=${reason}`,
      });
      result.push({
        name: entry.name,
        path: entry.filePath,
        content: `[UNREADABLE: ${reason}]`,
        missing:
          loaded.error instanceof FsSafeError &&
          (loaded.error.code === "symlink" || loaded.error.code === "outside-workspace"),
      });
    }
  }
  return result;
}
