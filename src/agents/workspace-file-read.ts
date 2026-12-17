import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isRootFileMissingFailure } from "../infra/boundary-file-read.js";
import { hasErrnoCode } from "../infra/errno.js";
import { runFsSafeFilesystemTask } from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { decodeNativeWorkerFailure } from "../infra/worker-native-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readWorkspaceEntryNames } from "../memory/root-memory-files.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { getAgentWorkspaceAccess } from "./workspace-access.js";
import {
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_USER_FILENAME,
  WORKSPACE_BOOTSTRAP_FILENAMES,
  type WorkspaceBootstrapFile,
  type WorkspaceBootstrapFileName,
} from "./workspace-bootstrap-policy.js";
import {
  projectWorkspaceBootstrapForPrompt,
  readLocalWorkspaceFileWithGuards,
  workspaceBootstrapFileMaxBytes,
  type WorkspaceFileRead,
} from "./workspace-bootstrap-read.js";
import type {
  WorkspaceFileSourceIdentity,
  WorkspaceGuardedReadResult,
} from "./workspace-filesystem.types.js";

const workspaceLogger = createSubsystemLogger("workspace");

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
        content: projectWorkspaceBootstrapForPrompt(filePath, data.toString("utf-8")),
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

export async function loadWorkspaceBootstrapFiles(
  dir: string,
  names?: readonly WorkspaceBootstrapFileName[],
): Promise<WorkspaceBootstrapFile[]> {
  const resolvedDir = resolveUserPath(dir);
  const access = getAgentWorkspaceAccess(resolvedDir);
  const requested = WORKSPACE_BOOTSTRAP_FILENAMES.filter(
    (name) => names === undefined || names.includes(name),
  );
  const requiresExactName = (name: WorkspaceBootstrapFileName) =>
    name === DEFAULT_MEMORY_FILENAME || name === DEFAULT_USER_FILENAME;
  const rootNames =
    !access && requested.some(requiresExactName)
      ? await readWorkspaceEntryNames(resolvedDir).catch(() => undefined)
      : undefined;
  const entries = requested
    .filter((name) => !rootNames || !requiresExactName(name) || rootNames.includes(name))
    .map((name) => ({ name, filePath: path.join(resolvedDir, name) }));
  const reads =
    isMainThread && !access && !getAgentWorkspaceAccess(resolvedDir)
      ? await runWorkspaceFilesystemReads(
          resolvedDir,
          entries.map((entry) => entry.filePath),
        )
      : await settleCurrentReadPreparations(
          entries.map(({ filePath }) =>
            readWorkspaceFileWithGuards({ filePath, workspaceDir: resolvedDir }),
          ),
        );
  const result: WorkspaceBootstrapFile[] = [];
  for (const [index, entry] of entries.entries()) {
    const loaded = reads[index]!;
    if (loaded.ok) {
      result.push(createLoadedWorkspaceBootstrapFile(entry.name, entry.filePath, loaded));
    } else if (isRootFileMissingFailure(loaded)) {
      if (requiresExactName(entry.name)) {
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
