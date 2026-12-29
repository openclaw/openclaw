import fsSync, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  movePathWithCopyFallback,
  type MovePathPublicationReceipt,
} from "@openclaw/fs-safe/atomic";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root as fsSafeRoot } from "@openclaw/fs-safe/root";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { requireDirectorySync, syncDirectory } from "./directory-durability.js";
import { ignoreMissingPath } from "./errno.js";
import { formatErrorMessage, formatErrorMessageWithCode, hasErrnoCode, isErrno } from "./errors.js";
import { isRemovalIoError, removePathWithinRoot } from "./fs-safe-remove.js";
import { retainMutationAuthority } from "./mutation-authority.js";
import type {
  createPackageIntegrityReader,
  PackageLauncherFingerprint,
} from "./package-update-integrity.js";
import { resolvePackageUpdateLauncherNames } from "./package-update-launcher-names.js";
import type { StagedPackageSwapParams } from "./package-update-swap-contract.js";
import { pathEntryExists as packagePathEntryExists } from "./path-existence.js";
import { retryAsync } from "./retry.js";
import { UPDATE_CLEANUP_BUDGET_MS } from "./update-maintenance.js";

const PACKAGE_MANAGER_SWAP_SOURCE_HARDLINKS = "allow" as const;
const log = createSubsystemLogger("update/package-launchers");

export function assertPackagePathIdentity(
  filePath: string,
  expected: BigIntStats | undefined,
): void {
  let current: BigIntStats | undefined;
  try {
    current = fsSync.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch (cause) {
    throw new FsSafeError("path-mismatch", `package path could not be verified: ${filePath}`, {
      cause: cause instanceof Error ? cause : undefined,
    });
  }
  if (
    expected
      ? !current ||
        current.dev !== expected.dev ||
        current.ino !== expected.ino ||
        current.isDirectory() !== expected.isDirectory() ||
        current.isSymbolicLink() !== expected.isSymbolicLink() ||
        (process.platform === "win32" &&
          (current.dev === 0n || current.ino === 0n || expected.dev === 0n || expected.ino === 0n))
      : current !== undefined
  ) {
    throw new FsSafeError("path-mismatch", `package path changed: ${filePath}`);
  }
}

export function createPackagePathAssertion(
  filePath: string,
  expected: BigIntStats,
  assertParents: () => void,
): () => void {
  return () => {
    assertParents();
    assertPackagePathIdentity(filePath, expected);
  };
}

export { packagePathEntryExists };

export async function activateStagedNpmPackageRoot(
  source: string,
  destination: string,
  assertCurrent?: () => void,
  unjournaled?: {
    assertCaller?: () => void;
    onPublished?: () => void;
    warnings: string[];
    platform?: NodeJS.Platform;
  },
): Promise<void> {
  if (assertCurrent) {
    const assertOwner = retainMutationAuthority(assertCurrent);
    assertOwner();
    await fs.rename(source, destination);
    return;
  }
  const assertCaller = retainMutationAuthority(unjournaled?.assertCaller ?? (() => {}));
  const onPublished = () => {
    unjournaled?.onPublished?.();
    assertCaller();
  };
  const stat = await fs.lstat(source);
  if (!stat.isSymbolicLink()) {
    await movePackageRoot(source, destination, {
      operation: "activation",
      assertCaller,
      onPublished,
      warn: (message) => unjournaled?.warnings.push(message),
      platform: unjournaled?.platform,
    });
    return;
  }

  const canonicalSource = await fs.realpath(source);
  assertCaller();
  await fs.symlink(
    canonicalSource,
    destination,
    process.platform === "win32" ? "junction" : undefined,
  );
  onPublished();
}

export async function movePackageRoot(
  source: string,
  destination: string,
  options: {
    operation: string;
    assertCaller: () => void;
    assertBeforeRename?: () => void;
    onPublished: (receipt: MovePathPublicationReceipt) => void;
    warn: (message: string) => void;
    sourceHardlinks?: "allow" | "reject";
    platform?: NodeJS.Platform;
  },
): Promise<void> {
  const assertCaller = retainMutationAuthority(options.assertCaller);
  const assertBeforeRename = () => {
    options.assertBeforeRename?.();
    assertCaller();
  };
  const sourceHardlinks = options.sourceHardlinks ?? PACKAGE_MANAGER_SWAP_SOURCE_HARDLINKS;
  if ((options.platform ?? process.platform) === "win32" && sourceHardlinks === "allow") {
    const identity = await renamePackageRootWithWindowsRetries(
      source,
      destination,
      assertBeforeRename,
      { operation: options.operation, warn: options.warn },
    );
    options.onPublished({ path: destination, dev: identity.dev, ino: identity.ino });
    return;
  }
  await movePathWithCopyFallback({
    from: source,
    sourceHardlinks,
    to: destination,
    assertBeforeRename,
    assertBeforeMutation: assertCaller,
    onDestinationPublished: options.onPublished,
  });
}

export async function backupNpmPackageRoot(
  source: string,
  destination: string,
  assertCaller: (() => void) | undefined,
  warnings: string[],
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "win32") {
    assertCaller?.();
    await fs.rename(source, destination);
    return;
  }
  await renamePackageRootWithWindowsRetries(
    source,
    destination,
    retainMutationAuthority(assertCaller ?? (() => {})),
    {
      operation: "backup",
      warn: (message) => warnings.push(message),
    },
  );
}

export type RenameWait = { deadlineAtMs?: number; signal?: AbortSignal };

export async function renameStagedNpmPackageRoot(
  source: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
  wait: RenameWait = {},
): Promise<void> {
  if (platform !== "win32") {
    await fs.rename(source, destination);
    return;
  }
  const assertCurrent = () => wait.signal?.throwIfAborted();
  await renamePackageRootWithWindowsRetries(source, destination, assertCurrent, {
    operation: "staging",
    deadlineAtMs: wait.deadlineAtMs,
  });
}

async function renamePackageRootWithWindowsRetries(
  source: string,
  destination: string,
  assertCurrent: () => void,
  options: { operation: string; warn?: (message: string) => void; deadlineAtMs?: number },
): Promise<BigIntStats> {
  const deadlineAtMs = options.deadlineAtMs;
  const sourceIdentity = fsSync.lstatSync(source, { bigint: true });
  const parents = [...new Set([path.dirname(source), path.dirname(destination)])].map(
    (directory) => ({ directory, identity: fsSync.lstatSync(directory, { bigint: true }) }),
  );
  let renameFailure: Error | undefined;
  let attempts = 0;
  try {
    await retryAsync(
      async () => {
        if (
          renameFailure !== undefined &&
          deadlineAtMs !== undefined &&
          Date.now() >= deadlineAtMs
        ) {
          throw renameFailure;
        }
        renameFailure = undefined;
        assertCurrent();
        for (const { directory, identity } of parents) {
          assertPackagePathIdentity(directory, identity);
        }
        assertPackagePathIdentity(source, sourceIdentity);
        assertPackagePathIdentity(destination, undefined);
        attempts++;
        try {
          await fs.rename(source, destination);
        } catch (error) {
          renameFailure = error instanceof Error ? error : new Error(String(error));
          throw renameFailure;
        }
      },
      {
        attempts: 16,
        minDelayMs: 250,
        maxDelayMs: 5_000,
        delayMs: ({ attempt }) => {
          const backoffMs = Math.min(5_000, 250 * 2 ** (attempt - 1));
          return deadlineAtMs === undefined
            ? backoffMs
            : Math.min(backoffMs, Math.max(deadlineAtMs - Date.now(), 0));
        },
        shouldRetry: (error) =>
          error === renameFailure &&
          ["EPERM", "EBUSY", "EACCES"].some((code) => hasErrnoCode(error, code)) &&
          (deadlineAtMs === undefined || Date.now() < deadlineAtMs),
        onRetry: ({ err, attempt, maxAttempts, delayMs }) => {
          if (options.warn) {
            options.warn(
              `Windows package ${options.operation} rename ${source} -> ${destination} failed: ${formatErrorMessage(err)}; retry ${attempt + 1}/${maxAttempts} in ${delayMs}ms.`,
            );
          }
        },
      },
    );
  } catch (error) {
    if (error !== renameFailure) {
      throw error;
    }
    throw Object.assign(
      new Error(
        `Windows package ${options.operation} rename failed after ${attempts} attempts: ${source} -> ${destination}: ${formatErrorMessage(error)}. Close processes holding this installation and check its permissions before retrying.`,
        { cause: error },
      ),
      { code: isErrno(error) ? error.code : undefined },
    );
  }
  return sourceIdentity;
}

export function removePackagePath(
  target: string,
  assertCurrent = () => {},
  signal?: AbortSignal,
): Promise<void> {
  const assertOwner = retainMutationAuthority(assertCurrent);
  assertOwner();
  if (!fsSync.lstatSync(target, { throwIfNoEntry: false })) {
    return Promise.resolve();
  }
  return removePathWithinRoot({
    rootDir: path.dirname(target),
    relativePath: path.basename(target),
    recursive: true,
    force: true,
    symlinks: "unlink",
    assertBeforeMutation: assertOwner,
    signal,
  });
}

export async function copyPackagePathEntry(
  source: string,
  destination: string,
  assertCaller = () => {},
  beforePublish?: (staged: string) => void,
): Promise<void> {
  const assertCurrent = retainMutationAuthority(assertCaller);
  assertCurrent();
  const sourceIdentity = fsSync.lstatSync(source, { bigint: true });
  if (sourceIdentity.isDirectory() && beforePublish) {
    throw new Error("Journal-owned launcher publication requires a file or symlink.");
  }
  const destinationParent = await fs.realpath(path.dirname(destination));
  assertCurrent();
  const parentIdentity = fsSync.lstatSync(destinationParent, { bigint: true });
  if (!parentIdentity.isDirectory() || parentIdentity.isSymbolicLink()) {
    throw new FsSafeError("path-mismatch", "package destination parent changed");
  }
  const target = path.join(destinationParent, path.basename(destination));
  let destinationIdentity = fsSync.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const assertParent = retainMutationAuthority(() => {
    assertCurrent();
    assertPackagePathIdentity(destinationParent, parentIdentity);
  });
  assertParent();
  const staging = await fs.mkdtemp(path.join(destinationParent, ".openclaw-shim-stage-"));
  const stagingIdentity = fsSync.lstatSync(staging, { bigint: true });
  const staged = path.join(staging, "entry");
  const assertStaging = createPackagePathAssertion(staging, stagingIdentity, assertParent);
  let failure: { error: unknown } | undefined;
  try {
    const stagedRoot = await fsSafeRoot(staging, { assertBeforeMutation: assertStaging });
    assertStaging();
    const copyEntry = async (
      from: string,
      relativePath: string,
      identity: BigIntStats,
      assertParents: () => void,
      nested: boolean,
    ): Promise<void> => {
      const assertEntry = createPackagePathAssertion(from, identity, assertParents);
      assertEntry();
      const to = path.join(staging, relativePath);
      if (identity.isDirectory()) {
        await stagedRoot.mkdir(relativePath, { assertBeforeMutation: assertEntry });
        assertEntry();
        const directoryIdentity = fsSync.lstatSync(to, { bigint: true });
        const assertDirectory = createPackagePathAssertion(to, directoryIdentity, assertEntry);
        const names = (await fs.readdir(from)).toSorted();
        assertDirectory();
        const children = names.map((name) => ({
          name,
          identity: fsSync.lstatSync(path.join(from, name), { bigint: true }),
        }));
        for (const child of children) {
          await copyEntry(
            path.join(from, child.name),
            path.join(relativePath, child.name),
            child.identity,
            assertDirectory,
            true,
          );
        }
        assertDirectory();
        await fs.chmod(to, Number(identity.mode));
      } else if (identity.isSymbolicLink()) {
        let linkTarget = await fs.readlink(from);
        assertEntry();
        if (nested && !path.isAbsolute(linkTarget)) {
          linkTarget = path.resolve(path.dirname(from), linkTarget);
        }
        await fs.symlink(linkTarget, to);
        assertEntry();
        const linkIdentity = fsSync.lstatSync(to, { bigint: true });
        const assertLink = createPackagePathAssertion(to, linkIdentity, assertEntry);
        if (nested) {
          if (process.platform === "darwin") {
            assertLink();
            await fs.lchmod(to, Number(identity.mode));
            assertLink();
          }
        } else {
          const ownership = destinationIdentity?.isSymbolicLink() ? destinationIdentity : identity;
          const preserveOwnership = async () => {
            try {
              await fs.lchown(to, Number(ownership.uid), Number(ownership.gid));
            } catch (error) {
              if (
                (!hasErrnoCode(error, "EPERM") && !hasErrnoCode(error, "EACCES")) ||
                !process.geteuid ||
                !process.getegid
              ) {
                throw error;
              }
              assertLink();
              await fs.lchown(to, process.geteuid(), process.getegid());
              log.warn(
                `Could not preserve launcher symlink ownership from ${source}; using updater ownership`,
              );
            }
          };
          for (const [field, preserve] of [
            ["ownership", preserveOwnership],
            ...(process.platform === "darwin"
              ? ([["mode", () => fs.lchmod(to, Number(identity.mode))]] as const)
              : []),
          ] as const) {
            assertLink();
            try {
              await preserve();
            } catch (error) {
              assertLink();
              if (
                !["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].some((code) =>
                  hasErrnoCode(error, code),
                )
              ) {
                throw error;
              }
              log.warn(
                `Could not preserve launcher symlink ${field} from ${source}; continuing with the copied link`,
              );
            }
            assertLink();
          }
        }
      } else if (identity.isFile()) {
        await stagedRoot.copyIn(relativePath, from, {
          assertBeforeMutation: assertEntry,
          sourceHardlinks: PACKAGE_MANAGER_SWAP_SOURCE_HARDLINKS,
          preserveSourceMode: true,
          mkdir: false,
          durable: !beforePublish,
        });
      } else {
        throw new Error(`Unsupported package entry: ${from}`);
      }
      assertEntry();
    };
    await copyEntry(source, "entry", sourceIdentity, assertStaging, false);
    assertStaging();
    const stagedIdentity = fsSync.lstatSync(staged, { bigint: true });
    if (beforePublish && sourceIdentity.isFile()) {
      const opened = await stagedRoot.open("entry");
      try {
        assertStaging();
        assertPackagePathIdentity(staged, stagedIdentity);
        const openedIdentity = fsSync.fstatSync(opened.handle.fd, { bigint: true });
        if (
          openedIdentity.dev !== stagedIdentity.dev ||
          openedIdentity.ino !== stagedIdentity.ino
        ) {
          throw new FsSafeError("path-mismatch", "staged package launcher changed before sync");
        }
        await opened.handle.sync();
        assertStaging();
        assertPackagePathIdentity(staged, stagedIdentity);
      } finally {
        await opened.handle.close();
      }
    }
    assertPackagePathIdentity(target, destinationIdentity);
    if (sourceIdentity.isDirectory()) {
      await removePackagePath(
        target,
        retainMutationAuthority(() => {
          assertStaging();
          if (fsSync.lstatSync(target, { throwIfNoEntry: false })) {
            assertPackagePathIdentity(target, destinationIdentity);
          }
        }),
      );
      destinationIdentity = undefined;
    }
    assertStaging();
    assertPackagePathIdentity(staged, stagedIdentity);
    assertPackagePathIdentity(target, destinationIdentity);
    if (beforePublish) {
      requireDirectorySync(await syncDirectory(staging), "Staged package launcher");
      assertStaging();
      assertPackagePathIdentity(staged, stagedIdentity);
      assertPackagePathIdentity(target, destinationIdentity);
    }
    beforePublish?.(staged);
    assertStaging();
    assertPackagePathIdentity(staged, stagedIdentity);
    assertPackagePathIdentity(target, destinationIdentity);
    await fs.rename(staged, target);
    assertParent();
    if (beforePublish) {
      for (const directory of [staging, destinationParent]) {
        assertStaging();
        assertPackagePathIdentity(target, stagedIdentity);
        requireDirectorySync(await syncDirectory(directory), "Package launcher publication");
        assertStaging();
        assertPackagePathIdentity(target, stagedIdentity);
      }
    }
  } catch (error) {
    failure = { error };
  } finally {
    try {
      await removePackagePath(staging, () => {
        assertPackagePathIdentity(destinationParent, parentIdentity);
        if (fsSync.lstatSync(staging, { throwIfNoEntry: false })) {
          assertPackagePathIdentity(staging, stagingIdentity);
        }
      });
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) {
    throw failure.error;
  }
}

export type PackageLauncherBackup = {
  backupDir?: string;
  entries: Array<{
    source: string;
    destination: string;
    backup: string | null;
    fingerprint?: PackageLauncherFingerprint;
  }>;
};

export async function capturePackageLaunchers(
  snapshot: PackageLauncherBackup,
  params: Pick<StagedPackageSwapParams, "packageName" | "installTarget" | "stage">,
  targetLayout: { globalRoot: string; binDir: string },
  reader: ReturnType<typeof createPackageIntegrityReader>,
): Promise<void> {
  const native = params.stage.native;
  await fs.mkdir(targetLayout.globalRoot, { recursive: true });
  const shimEntries =
    params.installTarget.directNodeModulesRoot === true
      ? []
      : resolvePackageUpdateLauncherNames(
          params.packageName,
          await (
            native
              ? fs.readdir(params.stage.layout.binDir)
              : reader.entries(params.stage.layout.binDir)
          ).catch((error: unknown) => ignoreMissingPath(error) ?? []),
        );
  if (shimEntries.length > 0) {
    snapshot.backupDir = await fs.mkdtemp(
      path.join(targetLayout.globalRoot, ".openclaw.shim-backup-"),
    );
    await fs.mkdir(targetLayout.binDir, { recursive: true });
    for (const entry of shimEntries) {
      const destination = path.join(targetLayout.binDir, entry);
      const backup = (await (native
        ? packagePathEntryExists(destination)
        : reader.exists(destination)))
        ? path.join(snapshot.backupDir, entry)
        : null;
      const fingerprint = backup && !native ? await reader.launcher(destination) : undefined;
      if (backup) {
        await copyPackagePathEntry(destination, backup);
      }
      snapshot.entries.push({
        source: path.join(params.stage.layout.binDir, entry),
        destination,
        backup,
        fingerprint,
      });
    }
  }
}

export async function restoreNpmPackageRoot(params: {
  liveRoot: string;
  backupRoot: string;
  displacedRoot: string;
  candidatePresent: boolean;
  assertCurrent?: () => void;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const assertCurrent = retainMutationAuthority(params.assertCurrent ?? (() => {}));
  const restoreRename =
    (params.platform ?? process.platform) === "win32"
      ? (from: string, to: string) =>
          renamePackageRootWithWindowsRetries(from, to, assertCurrent, { operation: "restore" })
      : (from: string, to: string) => fs.rename(from, to);
  if (params.candidatePresent) {
    assertCurrent();
    await restoreRename(params.liveRoot, params.displacedRoot);
  }
  try {
    assertCurrent();
    await restoreRename(params.backupRoot, params.liveRoot);
  } catch (error) {
    assertCurrent();
    if (params.candidatePresent) {
      try {
        await restoreRename(params.displacedRoot, params.liveRoot);
      } catch (compensationError) {
        assertCurrent();
        if (await packagePathEntryExists(params.liveRoot)) {
          throw compensationError;
        }
        throw new Error(
          `${formatErrorMessage(compensationError)}; ${params.liveRoot} is missing. Restore a bootable installation by moving ${params.backupRoot} (the previous package) or ${params.displacedRoot} (the rejected update) to ${params.liveRoot} after closing processes that hold them.`,
          { cause: compensationError },
        );
      }
    } else if (!(await packagePathEntryExists(params.liveRoot))) {
      assertCurrent();
      throw new Error(
        `${formatErrorMessage(error)}; ${params.liveRoot} is missing. Restore the previous package by moving ${params.backupRoot} to ${params.liveRoot} after closing processes that hold it.`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function discardPackageUpdateBackup(
  backupPath: string,
  label: string,
  globalRoot: string,
  assertCaller = () => {},
  cleanupDeadlineAtMs = performance.now() +
    resolveTimeoutMs("infra.update-cleanup-budget", UPDATE_CLEANUP_BUDGET_MS),
): Promise<string | null> {
  const assertCurrent = retainMutationAuthority(assertCaller);
  assertCurrent();
  const backupIdentity = fsSync.lstatSync(backupPath, { bigint: true, throwIfNoEntry: false });
  if (!backupIdentity) {
    return null;
  }
  const backupParent = fsSync.realpathSync(path.dirname(backupPath));
  const retiredParent = fsSync.realpathSync(globalRoot);
  const parents = [backupParent, retiredParent].map((directory) => ({
    directory,
    identity: fsSync.lstatSync(directory, { bigint: true }),
  }));
  const backup = path.join(backupParent, path.basename(backupPath));
  const assertParents = retainMutationAuthority(() => {
    assertCurrent();
    for (const { directory, identity } of parents) {
      assertPackagePathIdentity(directory, identity);
    }
  });
  const assertBackup = retainMutationAuthority(() => {
    assertParents();
    if (fsSync.lstatSync(backup, { throwIfNoEntry: false })) {
      assertPackagePathIdentity(backup, backupIdentity);
    }
  });
  const cleanupExpired = new Error("Obsolete backup cleanup budget expired");
  const cleanup = new AbortController();
  try {
    await removePackagePath(
      backup,
      () => {
        assertBackup();
        if (performance.now() >= cleanupDeadlineAtMs) {
          cleanup.abort(cleanupExpired);
        }
      },
      cleanup.signal,
    );
    return null;
  } catch (error) {
    assertBackup();
    if (error !== cleanupExpired && !isRemovalIoError(error)) {
      throw error;
    }
    const expiredMessage = `cleanup budget expired after ${resolveTimeoutMs("infra.update-cleanup-budget", UPDATE_CLEANUP_BUDGET_MS)}ms; preserved ${label} at ${backupPath} for delayed cleanup${error === cleanupExpired ? "" : `; ${formatErrorMessage(error)}`}`;
    if (error === cleanupExpired || performance.now() >= cleanupDeadlineAtMs) {
      return fsSync.lstatSync(backup, { throwIfNoEntry: false }) ? expiredMessage : null;
    }
    const retiredPath = path.join(
      retiredParent,
      path.basename(backupPath).replace(/^\.openclaw\./, ".openclaw-"),
    );
    try {
      assertBackup();
      assertPackagePathIdentity(backup, backupIdentity);
      assertPackagePathIdentity(retiredPath, undefined);
      if (performance.now() >= cleanupDeadlineAtMs) {
        return expiredMessage;
      }
      await fs.rename(backup, retiredPath);
      assertParents();
      assertPackagePathIdentity(retiredPath, backupIdentity);
      return `preserved ${label} at ${retiredPath} for delayed cleanup: ${formatErrorMessageWithCode(error)}`;
    } catch (retirementError) {
      assertBackup();
      assertPackagePathIdentity(backup, backupIdentity);
      if (!isRemovalIoError(retirementError)) {
        throw retirementError;
      }
      return `preserved ${label} at ${backupPath}; removal failed: ${formatErrorMessageWithCode(error)}; retirement rename failed: ${formatErrorMessageWithCode(retirementError)}; remove it manually after verifying the installation`;
    }
  }
}

export async function restorePackageLauncher(
  shim: PackageLauncherBackup["entries"][number],
  assertCurrent: () => void,
  beforePublish?: (staged: string) => void,
): Promise<void> {
  try {
    if (shim.backup) {
      await copyPackagePathEntry(shim.backup, shim.destination, assertCurrent, beforePublish);
    } else {
      await removePackagePath(shim.destination, assertCurrent);
    }
  } catch (error) {
    throw new Error(
      `launcher ${shim.destination}${shim.backup ? ` from retained backup ${shim.backup}` : ""}: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}

export async function discardPackageLauncherBackup(
  snapshot: PackageLauncherBackup,
  globalRoot: string,
  assertCurrent?: () => void,
  cleanupDeadlineAtMs?: number,
): Promise<string | null> {
  return snapshot.backupDir
    ? await discardPackageUpdateBackup(
        snapshot.backupDir,
        "shim backup",
        globalRoot,
        assertCurrent,
        cleanupDeadlineAtMs,
      )
    : null;
}

export async function removePackageUpdatePath(targetPath: string): Promise<boolean> {
  try {
    await removePackagePath(targetPath);
    return true;
  } catch {
    return false;
  }
}
