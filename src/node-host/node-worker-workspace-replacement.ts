import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sleepWithAbort } from "../infra/backoff.js";
import { retryAsync } from "../infra/retry.js";

const WINDOWS_HELD_FILE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function renameDirectory(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  await retryAsync(() => fsp.rename(source, destination), {
    attempts: 6,
    minDelayMs: 100,
    maxDelayMs: 1600,
    sleep: (ms) => sleepWithAbort(ms, signal),
    shouldRetry: (error) =>
      process.platform === "win32" && WINDOWS_HELD_FILE_CODES.has(extractErrorCode(error) ?? ""),
  });
}

async function removeTransferArtifact(target: string): Promise<void> {
  await fsp.rm(target, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 5 : 0,
    retryDelay: 100,
  });
}

export async function recoverWorkspaceReplacement(workspaceDir: string): Promise<void> {
  const parent = path.dirname(workspaceDir);
  const workspaceName = path.basename(workspaceDir);
  await fsp.mkdir(parent, { recursive: true, mode: 0o700 });
  const entries = (await fsp.readdir(parent, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
  const stagingPrefix = `.${workspaceName}.workspace-transfer-`;
  const staging = entries.filter((entry) => entry.name.startsWith(stagingPrefix));
  const backups = entries.filter((entry) => entry.name.startsWith(`${workspaceName}.previous-`));
  for (const entry of staging) {
    await removeTransferArtifact(path.join(parent, entry.name));
  }
  const workspaceExists = await fsp
    .lstat(workspaceDir)
    .then((stats) => {
      if (!stats.isDirectory()) {
        throw new Error("workspace transfer target is not an owned directory");
      }
      return true;
    })
    .catch((error: unknown) => {
      if (extractErrorCode(error) === "ENOENT") {
        return false;
      }
      throw error;
    });
  const validBackups = backups.map((entry) => path.join(parent, entry.name));
  if (!workspaceExists) {
    if (validBackups.length > 1) {
      throw new Error("workspace transfer recovery found multiple prior workspaces");
    }
    if (validBackups.length === 1) {
      await renameDirectory(validBackups[0]!, workspaceDir);
    }
    return;
  }
  await Promise.all(
    validBackups.map((backup) => removeTransferArtifact(backup).catch(() => undefined)),
  );
}

export async function replaceNodeWorkerDirectory(
  destination: string,
  staging: string,
  kind: "workspace" | "bundle",
  signal?: AbortSignal,
): Promise<void> {
  const backup = `${destination}.previous-${process.pid}-${randomUUID()}`;
  let movedOld = false;
  signal?.throwIfAborted();
  try {
    await renameDirectory(destination, backup, signal);
    movedOld = true;
  } catch (error) {
    if (extractErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  try {
    signal?.throwIfAborted();
    await renameDirectory(staging, destination, signal);
  } catch (error) {
    if (movedOld) {
      try {
        await renameDirectory(backup, destination);
      } catch (rollbackError) {
        const recoveryError = new Error(`${kind} transfer rollback failed; recover ${backup}`, {
          cause: error,
        });
        Object.defineProperty(recoveryError, "rollbackError", {
          value: rollbackError,
        });
        throw recoveryError;
      }
    }
    throw error;
  }
  if (movedOld) {
    await (
      kind === "workspace"
        ? removeTransferArtifact(backup)
        : fsp.rm(backup, { recursive: true, force: true })
    ).catch(() => undefined);
  }
}
