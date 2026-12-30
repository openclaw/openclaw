import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertDirectoryIdentitySync, readDirectoryIdentity } from "@openclaw/fs-safe/advanced";
import type { MovePathPublicationReceipt } from "@openclaw/fs-safe/atomic";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { hasErrnoCode } from "./errno.js";
import { isRemovalIoError, removePathWithinRoot } from "./fs-safe-remove.js";
import { FsSafeError, pathExists } from "./fs-safe.js";
import {
  readGitDirectoryPointerTarget,
  readGitMetadataDirectories,
  readGitMetadataPrefix,
  readGitObjectStorageDependencies,
  resolveGitStoragePath,
} from "./git-root.js";
import type { GitSourceLocation } from "./git-source.js";
import { runInstallCommand } from "./install-command.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";
import { sanitizeManifestForNpmInstall } from "./install-package-manifest.js";
import { withInstallActivity, type InstallActivityObserver } from "./install-progress.js";
import {
  assertCanonicalPathWithinBase,
  assertInstallBaseStable,
  describeInstallStagingOverlap,
  INSTALL_BASE_CHANGED_ERROR_MESSAGE,
  INSTALL_ROLLBACK_DIR_PREFIX,
  INSTALL_STAGE_DIR_PREFIX,
  INSTALL_TRANSACTION_DIR_PREFIX,
  resolveInstallPublishTarget,
} from "./install-safe-path.js";
import { formatNpmCommandFailureOutput } from "./install-source-utils.js";
import { retainMutationAuthority } from "./mutation-authority.js";
import { resolveNpmCommand } from "./npm-command.js";
import { movePackageRoot } from "./package-update-filesystem.js";
import { isPathInside, isPathStrictlyInside } from "./path-guards.js";
import { createSafeNpmInstallArgs, createSafeNpmInstallEnv } from "./safe-package-install.js";
import { copyWindowsJunction } from "./windows-junction-copy.js";

type InstallSourceHardlinks = "package-manager" | "reject";

const INSTALL_BASE_CHANGED_ABORT_WARNING =
  "Install base directory changed during install; aborting staged publish.";
const INSTALL_BASE_CHANGED_BACKUP_WARNING =
  "Install base directory changed before backup cleanup; leaving backup in place.";
const STAGED_NPM_PROJECT_CONFIG_NAME = ".npmrc";
const STAGED_NPM_PROJECT_CONFIG_PREFIX = ".openclaw-install-hidden-npmrc-";

type HiddenProjectConfigFile = {
  hiddenDir: string;
  originalPath: string;
  hiddenPath: string;
} | null;

type InstallPackageDirFailure = { ok: false; error: string; recoveryIncomplete?: boolean };
type InstallPackageDirSuccess = { ok: true };

export function hasPackageRuntimeDependencies(manifest: {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}): boolean {
  return (
    Object.keys(manifest.dependencies ?? {}).length > 0 ||
    Object.keys(manifest.optionalDependencies ?? {}).length > 0
  );
}

async function hideProjectNpmConfigForInstall(targetDir: string): Promise<HiddenProjectConfigFile> {
  const originalPath = path.join(targetDir, STAGED_NPM_PROJECT_CONFIG_NAME);
  let hiddenDir = "";
  try {
    hiddenDir = await fs.mkdtemp(path.join(targetDir, STAGED_NPM_PROJECT_CONFIG_PREFIX));
    const hiddenPath = path.join(hiddenDir, STAGED_NPM_PROJECT_CONFIG_NAME);
    await fs.rename(originalPath, hiddenPath);
    return { hiddenDir, originalPath, hiddenPath };
  } catch (error) {
    if (hiddenDir) {
      await fs.rm(hiddenDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (hasErrnoCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

async function restoreProjectNpmConfigAfterInstall(
  hiddenConfig: HiddenProjectConfigFile,
): Promise<void> {
  if (!hiddenConfig) {
    return;
  }
  await fs.rename(hiddenConfig.hiddenPath, hiddenConfig.originalPath);
  await fs.rm(hiddenConfig.hiddenDir, { recursive: true, force: true });
}

function isInstallBaseChangedError(error: unknown): boolean {
  return error instanceof Error && error.message === INSTALL_BASE_CHANGED_ERROR_MESSAGE;
}

// The checkout and the paths stored in gitfiles can have different encodings.
// Use a one-to-one byte projection on POSIX for all three paths, including
// commondir. Only filesystem calls convert those paths back to buffers.
function checkGitSourceOverlap(
  origin: string | Buffer,
  targetDir: string,
  originGitDir?: string | Buffer,
): boolean | "unresolved-storage" {
  const windows = process.platform === "win32";
  const encoding = windows ? "utf8" : "latin1";
  const project = (name: string | Buffer) => Buffer.from(name).toString(encoding);
  const native = (name: string) => (windows ? name : Buffer.from(name, encoding));
  const real = (name: string) =>
    fsSync.realpathSync.native(native(name), { encoding: "buffer" }).toString(encoding);
  const root = project(targetDir);
  const traversesTarget = (entry: string) =>
    (windows || !entry.split("/").includes("..")) && isPathInside(root, entry);
  const inside = (name: string) => {
    const paths = new Set<string>();
    if (!resolveGitStoragePath(name, paths, () => {}, encoding)) {
      throw new Error("Cannot resolve the Git source path. Check the checkout and retry.");
    }
    return [...paths].some(traversesTarget);
  };
  const pointer = (file: string, prefix: string) =>
    readGitDirectoryPointerTarget(file, prefix, 0, encoding);

  const source = project(origin);
  if (inside(source)) {
    return true;
  }
  // Preserve POSIX bytes while checking Git storage. Bound directory and link
  // traversal; inspect a linked namespace only after checking its path.
  const usesTargetStorage = (dir: string): boolean | "unresolved-storage" => {
    try {
      for (const name of ["packed-refs", "shallow"]) {
        const file = path.join(dir, name);
        if (fsSync.lstatSync(native(file), { throwIfNoEntry: false })?.isSymbolicLink()) {
          if (inside(file)) {
            return true;
          }
          if (!fsSync.statSync(native(file)).isFile()) {
            return "unresolved-storage";
          }
        }
      }
      const roots = [path.join(dir, "refs"), path.join(dir, "reftable")];
      // Check packs and loose-object fanout directories in the primary and
      // alternate stores. Only directory entries and links are needed.
      const stores: string[] = [];
      const objects = readGitObjectStorageDependencies(dir, () => {}, encoding, {
        allowMissingAlternates: true,
        onObjectDirectory: (objectDir) => stores.push(objectDir),
      });
      if (objects.paths.some(traversesTarget)) {
        return true;
      }
      if (!objects.complete) {
        return "unresolved-storage";
      }
      for (const store of stores) {
        roots.push(path.join(store, "pack"));
        for (const name of fsSync.readdirSync(native(store), { encoding })) {
          if (/^[0-9a-f]{2}$/i.test(name)) {
            roots.push(path.join(store, name));
          }
        }
      }
      const pending = roots
        .filter((entry) => fsSync.lstatSync(native(entry), { throwIfNoEntry: false }))
        .map((entry) => ({ entry, depth: 0 }));
      const visited = new Set<string>();
      let remaining = 100_000;
      for (let next = pending.pop(); next; next = pending.pop()) {
        if (next.depth > 64) {
          return "unresolved-storage";
        }
        if (inside(next.entry)) {
          return true;
        }
        const resolved = real(next.entry);
        if (visited.has(resolved)) {
          continue;
        }
        visited.add(resolved);
        const stat = fsSync.statSync(native(resolved));
        if (stat.isFile()) {
          continue;
        }
        if (!stat.isDirectory()) {
          return "unresolved-storage";
        }
        const directory = fsSync.opendirSync(native(resolved), { encoding });
        try {
          for (let child = directory.readSync(); child; child = directory.readSync()) {
            // Regular files cannot redirect traversal. A large loose-object
            // store should consume only the budget for directories and links.
            if (!child.isDirectory() && !child.isSymbolicLink()) {
              continue;
            }
            if (--remaining < 0) {
              return "unresolved-storage";
            }
            pending.push({ entry: path.join(resolved, child.name), depth: next.depth + 1 });
          }
        } finally {
          directory.closeSync();
        }
      }
    } catch {
      return "unresolved-storage";
    }
    return false;
  };
  if (
    fsSync.statSync(origin).isFile() &&
    /^# v[23] git bundle\n/.test(readGitMetadataPrefix(origin, 16))
  ) {
    return false;
  }
  if (typeof origin === "string") {
    const normalizedOrigin = origin.replace(windows ? /[\\/]+$/ : /\/+$/, "");
    const useMetadata =
      originGitDir === undefined ||
      (typeof originGitDir === "string" &&
        originGitDir !== origin &&
        originGitDir !== normalizedOrigin);
    if (useMetadata) {
      const metadata = readGitMetadataDirectories(origin);
      if (metadata) {
        return (
          metadata.paths.some((entry) => traversesTarget(project(entry))) ||
          usesTargetStorage(project(metadata.commonDir))
        );
      }
    }
  }
  // Git accepts a worktree, a bare directory, or the gitfile itself. Prefer the
  // Git directory validated during acquisition so an invalid .git entry does not
  // hide a bare repository's own object alternates.
  const marker = `${source}${path.sep}.git`;
  const entry =
    originGitDir !== undefined
      ? project(originGitDir)
      : fsSync.existsSync(native(marker))
        ? marker
        : source;
  if (entry !== source && inside(entry)) {
    return true;
  }
  const gitDir = fsSync.statSync(native(entry)).isFile() ? pointer(entry, "gitdir: ") : entry;
  if (inside(gitDir)) {
    return true;
  }
  const common = `${gitDir}${path.sep}commondir`;
  const hasCommon = fsSync.existsSync(native(common));
  const commonDir = hasCommon ? pointer(common, "") : gitDir;
  if (hasCommon && (inside(common) || inside(commonDir))) {
    return true;
  }
  return usesTargetStorage(real(commonDir));
}

// A source nested inside the target would be deleted with the backup after publish.
// Only a verbatim directory copy can safely replace its own source.
// A recursive copy must not include its staging directory. Git clones only committed files.
export function describeInstallSourceOverlap(params: {
  sourceDir?: string;
  sourceArchivePath?: string;
  sourceOrigins?: readonly GitSourceLocation[];
  targetDir: string;
  stageParentDir: string;
}): string | undefined {
  const targetDir = resolvePathViaExistingAncestorSync(params.targetDir);
  // Preserve both a link entry (even through an aliased parent) and its referent.
  function overlaps(input: string): boolean {
    return (
      isPathStrictlyInside(params.targetDir, input) ||
      isPathStrictlyInside(targetDir, resolvePathViaExistingAncestorSync(input)) ||
      isPathStrictlyInside(
        targetDir,
        path.join(resolvePathViaExistingAncestorSync(path.dirname(input)), path.basename(input)),
      )
    );
  }
  for (const input of [params.sourceDir, params.sourceArchivePath]) {
    if (input !== undefined && overlaps(input)) {
      return `source ${input} is inside the install directory ${params.targetDir}`;
    }
  }
  if (params.sourceArchivePath) {
    const entries = new Set<string>();
    resolveGitStoragePath(params.sourceArchivePath, entries, () => {});
    if ([...entries].some((entry) => isPathInside(targetDir, entry))) {
      return `source ${params.sourceArchivePath} is inside the install directory ${params.targetDir}`;
    }
  }
  for (const { originPath, originGitDir } of params.sourceOrigins ?? []) {
    const overlap = checkGitSourceOverlap(originPath, targetDir, originGitDir);
    if (overlap === "unresolved-storage") {
      return "Cannot verify Git storage. Check the checkout’s ref, pack and shallow file links before retrying.";
    }
    if (overlap) {
      return `source ${originPath.toString()} overlaps the install directory ${params.targetDir}. Move or clone the checkout outside the install directory and retry.`;
    }
  }
  return describeInstallStagingOverlap(params.sourceDir, params.stageParentDir);
}

export type PackageDirInstallTransaction = {
  commit(assertCurrent?: () => void): Promise<void>;
  rollback(assertCurrent?: () => void): Promise<void>;
};

type PackageDirInstallTransactionRequest = {
  assertOwned?: () => void;
  prepareSettlement?: () => void | Promise<void>;
};

const PACKAGE_DIR_INSTALL_TRANSACTION = Symbol.for("openclaw.packageDirInstallTransaction");
const PACKAGE_DIR_INSTALL_TRANSACTION_REQUEST = Symbol.for(
  "openclaw.packageDirInstallTransactionRequest",
);

export function requestDeferredPackageDirInstall<T extends object>(
  params: T,
  assertOwned?: () => void,
  prepareSettlement?: () => void | Promise<void>,
): T {
  Object.defineProperty(params, PACKAGE_DIR_INSTALL_TRANSACTION_REQUEST, {
    configurable: false,
    enumerable: true,
    value: { assertOwned, prepareSettlement } satisfies PackageDirInstallTransactionRequest,
  });
  return params;
}

export function copyPackageDirInstallTransactionRequest<T extends object>(
  source: object,
  target: T,
): T {
  const request = resolvePackageDirInstallTransactionRequest(source);
  return request
    ? requestDeferredPackageDirInstall(target, request.assertOwned, request.prepareSettlement)
    : target;
}

function resolvePackageDirInstallTransactionRequest(
  params: object,
): PackageDirInstallTransactionRequest | undefined {
  return (
    params as {
      [PACKAGE_DIR_INSTALL_TRANSACTION_REQUEST]?: PackageDirInstallTransactionRequest;
    }
  )[PACKAGE_DIR_INSTALL_TRANSACTION_REQUEST];
}

function attachPackageDirInstallTransaction<T extends object>(
  result: T,
  transaction: PackageDirInstallTransaction,
): T {
  Object.defineProperty(result, PACKAGE_DIR_INSTALL_TRANSACTION, {
    configurable: false,
    enumerable: true,
    value: transaction,
  });
  return result;
}

export function resolvePackageDirInstallTransaction(
  result: object,
): PackageDirInstallTransaction | undefined {
  return (result as { [PACKAGE_DIR_INSTALL_TRANSACTION]?: PackageDirInstallTransaction })[
    PACKAGE_DIR_INSTALL_TRANSACTION
  ];
}

export async function installPackageDir<
  TAfterInstallFailure extends InstallPackageDirFailure = InstallPackageDirFailure,
>(params: {
  sourceDir?: string;
  /** Local archive that sourceDir was extracted from; the install must not delete it. */
  sourceArchivePath?: string;
  sourceOrigins?: readonly GitSourceLocation[];
  targetDir: string;
  installBaseMode?: number;
  mode: "install" | "update";
  timeoutMs: number;
  workTimeoutMs?: number | null;
  logger?: InstallActivityObserver & {
    info?: (message: string) => void;
    warn?: (message: string) => void;
  };
  copyErrorPrefix: string;
  hasDeps: boolean;
  prepareOnly?: boolean;
  publishDependenciesOnly?: boolean;
  omitOpenClawHostDependency?: boolean;
  sourceHardlinks?: InstallSourceHardlinks;
  depsLogMessage: string;
  afterCopy?: (installedDir: string) => void | Promise<void>;
  afterInstall?: (installedDir: string) => Promise<InstallPackageDirSuccess | TAfterInstallFailure>;
  afterBackup?: (backupDir: string) => Promise<InstallPackageDirSuccess | TAfterInstallFailure>;
  beforePersistentApply?: () => void;
  authorizeMutation?: () => Promise<void>;
  requireExistingTarget?: boolean;
}): Promise<InstallPackageDirSuccess | InstallPackageDirFailure | TAfterInstallFailure> {
  const transactionRequest = resolvePackageDirInstallTransactionRequest(params);
  const deferCommit = transactionRequest !== undefined;
  const originalAssertOwned = transactionRequest?.assertOwned;
  const originalPrepareSettlement = transactionRequest?.prepareSettlement;
  let settlementRefusal: { error: unknown } | undefined;
  const assertOwned = retainMutationAuthority(() => {
    if (settlementRefusal) {
      throw settlementRefusal.error;
    }
    originalAssertOwned?.();
  });
  const prepareSettlement = async () => {
    assertOwned();
    try {
      await originalPrepareSettlement?.();
      assertOwned();
    } catch (error) {
      settlementRefusal = { error };
      throw error;
    }
  };
  const assertSettlementOwned = retainMutationAuthority((assertCurrent?: () => void) => {
    assertOwned();
    assertCurrent?.();
  });
  params.logger?.info?.(terminalText`Installing to ${params.targetDir}…`);
  const installBaseDir = path.dirname(params.targetDir);
  const stageParentDir = params.publishDependenciesOnly
    ? path.dirname(installBaseDir)
    : installBaseDir;
  let initialInstallBaseRealPath: string;
  try {
    const sourceOverlap = describeInstallSourceOverlap({
      sourceDir: params.sourceDir,
      sourceArchivePath: params.sourceArchivePath,
      sourceOrigins: params.sourceOrigins,
      targetDir: params.targetDir,
      stageParentDir,
    });
    if (sourceOverlap) {
      return { ok: false, error: `${params.copyErrorPrefix}: ${sourceOverlap}` };
    }
    if (!params.publishDependenciesOnly) {
      await fs.mkdir(installBaseDir, { recursive: true, mode: params.installBaseMode });
    }
    initialInstallBaseRealPath = await fs.realpath(installBaseDir);
    await assertCanonicalPathWithinBase({
      baseDir: installBaseDir,
      candidatePath: params.targetDir,
      boundaryLabel: "install directory",
    });
  } catch (err) {
    return { ok: false, error: `${params.copyErrorPrefix}: ${String(err)}` };
  }
  let installBaseRealPath: string;
  let canonicalTargetDir: string;
  try {
    ({ installBaseRealPath, canonicalTargetDir } = await resolveInstallPublishTarget({
      installBaseDir,
      targetDir: params.targetDir,
    }));
    if (installBaseRealPath !== initialInstallBaseRealPath) {
      throw new Error(INSTALL_BASE_CHANGED_ERROR_MESSAGE);
    }
  } catch (err) {
    if (isInstallBaseChangedError(err)) {
      params.logger?.warn?.(INSTALL_BASE_CHANGED_ABORT_WARNING);
    }
    return { ok: false, error: `${params.copyErrorPrefix}: ${String(err)}` };
  }

  const baseIdentity = await readDirectoryIdentity(installBaseRealPath);
  const assertDirectoryIdentity = (directory: string, identity: { dev: bigint; ino: bigint }) => {
    try {
      assertDirectoryIdentitySync(directory, { dev: identity.dev, ino: identity.ino });
    } catch (error) {
      if (error instanceof FsSafeError && error.category === "policy") {
        throw new Error(`install directory changed: ${directory}`, { cause: error });
      }
      throw error;
    }
  };
  const assertRollbackOwned = (assertCurrent: () => void = assertOwned) => {
    assertCurrent();
    assertDirectoryIdentity(installBaseRealPath, baseIdentity);
  };
  const assertPersistentApply = retainMutationAuthority(() => {
    assertRollbackOwned();
    return params.beforePersistentApply?.();
  });
  const removeInstallTree = async (removal: {
    directory: string;
    identity: { dev: bigint; ino: bigint };
    assertOwner: () => void;
    recursive?: boolean;
    bestEffort?: boolean;
  }) => {
    const assertCurrent = retainMutationAuthority(() => {
      removal.assertOwner();
      assertDirectoryIdentity(installBaseRealPath, baseIdentity);
      if (fsSync.lstatSync(removal.directory, { throwIfNoEntry: false })) {
        assertDirectoryIdentity(removal.directory, removal.identity);
      }
    });
    try {
      await removePathWithinRoot({
        rootDir: installBaseRealPath,
        relativePath: path.relative(installBaseRealPath, removal.directory),
        recursive: removal.recursive !== false,
        force: true,
        symlinks: "unlink",
        assertBeforeMutation: assertCurrent,
      });
    } catch (error) {
      assertCurrent();
      if (!removal.bestEffort || !isRemovalIoError(error)) {
        throw error;
      }
    }
  };
  let stageDir: string | null = null;
  let originalIdentity: Awaited<ReturnType<typeof readDirectoryIdentity>> | undefined;
  const published: {
    backup: MovePathPublicationReceipt | null;
    install: MovePathPublicationReceipt | null;
    restore: MovePathPublicationReceipt | null;
  } = { backup: null, install: null, restore: null };
  const sourceHardlinks = params.sourceHardlinks === "package-manager" ? "allow" : "reject";
  const warn = (message: string) => params.logger?.warn?.(message);
  let quarantine:
    | { directory: string; identity: Awaited<ReturnType<typeof readDirectoryIdentity>> }
    | undefined;
  const rollback = async (assertCurrent: () => void = assertOwned) => {
    const installedIdentity = published.install;
    if (installedIdentity) {
      assertRollbackOwned(assertCurrent);
      if (published.backup && !published.restore) {
        assertDirectoryIdentity(published.backup.path, published.backup);
      }
      if (!quarantine) {
        const directory = await fs.mkdtemp(
          path.join(installBaseRealPath, INSTALL_ROLLBACK_DIR_PREFIX),
        );
        const identity = await readDirectoryIdentity(directory);
        try {
          await prepareSettlement();
          assertRollbackOwned(assertCurrent);
          assertDirectoryIdentity(directory, identity);
          assertDirectoryIdentity(canonicalTargetDir, installedIdentity);
          await fs.rename(canonicalTargetDir, path.join(directory, "package"));
          quarantine = { directory, identity };
        } catch (error) {
          await fs.rmdir(directory).catch(() => undefined);
          throw error;
        }
      }
      const detached = quarantine;
      await removeInstallTree({
        directory: path.join(detached.directory, "package"),
        identity: installedIdentity,
        assertOwner: () => assertDirectoryIdentity(detached.directory, detached.identity),
      });
    }
    await restoreBackup(assertCurrent);
    if (quarantine) {
      await removeInstallTree({
        directory: quarantine.directory,
        identity: quarantine.identity,
        assertOwner: () => {},
        recursive: false,
      });
    }
    published.install = null;
  };
  const fail = async (error: string, cause?: unknown) => {
    const heldFileHint =
      hasErrnoCode(cause, "EBUSY") || hasErrnoCode(cause, "EPERM")
        ? ". Files may be held by another process; stop the Gateway and retry this update."
        : "";
    const installBaseChanged = isInstallBaseChangedError(cause);
    let restoreError: string | undefined;
    if (installBaseChanged) {
      params.logger?.warn?.(INSTALL_BASE_CHANGED_ABORT_WARNING);
    } else {
      try {
        await rollback();
      } catch (restoreFailure) {
        restoreError = String(restoreFailure);
      }
      if (stageDir) {
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        stageDir = null;
      }
    }
    const recovery = [
      restoreError && `could not restore existing install: ${restoreError}`,
      published.install &&
        `install was published at ${published.install.path}; recovery incomplete`,
      published.backup && `backup recovery path: ${published.backup.path}`,
    ].filter(Boolean);
    const recoveryIncomplete = Boolean(restoreError || published.install || published.backup);
    return {
      ok: false as const,
      error: [error + heldFileHint, ...recovery].join("; "),
      ...(recoveryIncomplete ? { recoveryIncomplete: true } : {}),
    };
  };
  const restoreBackup = async (assertCurrent: () => void = assertOwned): Promise<void> => {
    if (!published.backup) {
      return;
    }
    const restoring = published.backup;
    try {
      await prepareSettlement();
      assertRollbackOwned(assertCurrent);
      if (!published.restore && fsSync.lstatSync(canonicalTargetDir, { throwIfNoEntry: false })) {
        if (!originalIdentity) {
          throw new Error(`install target changed during rollback: ${canonicalTargetDir}`);
        }
        const original = originalIdentity;
        await fs.cp(restoring.path, canonicalTargetDir, {
          recursive: true,
          verbatimSymlinks: true,
          force: false,
          mode: fsSync.constants.COPYFILE_EXCL,
          filter: (source, destination) => {
            assertRollbackOwned(assertCurrent);
            assertDirectoryIdentity(restoring.path, restoring);
            assertDirectoryIdentity(canonicalTargetDir, original);
            const existing = fsSync.lstatSync(destination, { throwIfNoEntry: false });
            const sourceStat = fsSync.lstatSync(source);
            if (
              existing &&
              (existing.isDirectory() !== sourceStat.isDirectory() ||
                existing.isSymbolicLink() !== sourceStat.isSymbolicLink())
            ) {
              throw new Error(`install entry changed during rollback: ${destination}`);
            }
            return !existing || existing.isDirectory();
          },
        });
        published.restore = { path: canonicalTargetDir, ...original };
      }
      if (published.restore) {
        const restored = published.restore;
        await removeInstallTree({
          directory: restoring.path,
          identity: restoring,
          assertOwner: () => {
            assertDirectoryIdentity(canonicalTargetDir, restored);
            assertRollbackOwned(assertCurrent);
          },
        });
      } else {
        await movePackageRoot(restoring.path, canonicalTargetDir, {
          operation: "plugin restore",
          assertBeforeRename: () => {
            assertDirectoryIdentity(restoring.path, restoring);
            if (fsSync.lstatSync(canonicalTargetDir, { throwIfNoEntry: false })) {
              throw new Error(`install target changed during rollback: ${canonicalTargetDir}`);
            }
          },
          assertCaller: () => {
            assertDirectoryIdentity(restoring.path, restoring);
            assertRollbackOwned(assertCurrent);
          },
          onPublished: (receipt) => {
            published.restore = receipt;
          },
          sourceHardlinks,
          warn,
        });
      }
      published.backup = null;
    } catch (error) {
      const recovery = published.restore
        ? `original install published at ${published.restore.path}; cleanup incomplete at ${restoring.path}`
        : `backup retained at ${restoring.path}`;
      throw new Error(`${String(error)}; ${recovery}`, { cause: error });
    }
  };

  try {
    await assertCanonicalPathWithinBase({
      baseDir: installBaseRealPath,
      candidatePath: canonicalTargetDir,
      boundaryLabel: "install directory",
    });
    stageDir = await fs.mkdtemp(
      path.join(
        params.publishDependenciesOnly ? path.dirname(installBaseRealPath) : installBaseRealPath,
        INSTALL_STAGE_DIR_PREFIX,
      ),
    );
    if (params.sourceDir !== undefined) {
      await withInstallActivity(params.logger, "files", () =>
        fs.cp(params.sourceDir!, stageDir!, {
          recursive: true,
          verbatimSymlinks: true,
          filter: copyWindowsJunction,
        }),
      );
    }
  } catch (err) {
    return await fail(`${params.copyErrorPrefix}: ${String(err)}`, err);
  }

  try {
    await params.afterCopy?.(stageDir);
  } catch (err) {
    return await fail(`post-copy validation failed: ${String(err)}`, err);
  }

  if (params.hasDeps) {
    const dependencyDir = stageDir;
    try {
      const restoreManifest = await sanitizeManifestForNpmInstall(
        stageDir,
        params.omitOpenClawHostDependency === true,
      );
      let npmFailure: string | undefined;
      try {
        const hiddenProjectNpmConfig = await hideProjectNpmConfigForInstall(stageDir);
        params.logger?.info?.(params.depsLogMessage);
        const npmRes = await withInstallActivity(
          params.logger,
          "dependencies",
          async () => {
            try {
              return await runInstallCommand(
                resolveNpmCommand(
                  createSafeNpmInstallArgs({
                    ignoreWorkspaces: true,
                  }),
                ),
                {
                  mayPrompt: true,
                  timeoutMs: resolveInstallWorkTimeoutMs(
                    params.workTimeoutMs,
                    Math.max(params.timeoutMs, 300_000),
                  ),
                  cwd: dependencyDir,
                  env: createSafeNpmInstallEnv(process.env, {
                    npmConfigCwd: dependencyDir,
                    ignoreWorkspaces: true,
                  }),
                },
              );
            } finally {
              await restoreProjectNpmConfigAfterInstall(hiddenProjectNpmConfig);
            }
          },
          (result) => result.code === 0,
        );
        if (npmRes.code !== 0) {
          npmFailure = `npm install failed: ${formatNpmCommandFailureOutput(npmRes)}`;
        }
      } finally {
        await restoreManifest();
      }
      if (npmFailure) {
        return await fail(npmFailure);
      }
    } catch (error) {
      return await fail(`npm install failed: ${String(error)}`, error);
    }
  }

  if (params.afterInstall) {
    try {
      const postInstallResult = await params.afterInstall(stageDir);
      if (!postInstallResult.ok) {
        const failed = await fail(postInstallResult.error);
        return { ...postInstallResult, ...failed };
      }
    } catch (err) {
      return await fail(`post-install validation failed: ${String(err)}`, err);
    }
  }

  if (params.prepareOnly) {
    try {
      await fs.rm(stageDir, { recursive: true, force: true });
      stageDir = null;
      return { ok: true };
    } catch (error) {
      return await fail(`prepared package cleanup failed: ${String(error)}`, error);
    }
  }

  const hasUpdateTarget = params.mode === "update" && (await pathExists(canonicalTargetDir));
  if (params.requireExistingTarget && !hasUpdateTarget) {
    return await fail(`${params.copyErrorPrefix}: required update target disappeared`);
  }
  if (hasUpdateTarget) {
    const backupRoot = path.join(installBaseRealPath, `${INSTALL_TRANSACTION_DIR_PREFIX}backups`);
    const backupPath = path.join(
      backupRoot,
      `${path.basename(canonicalTargetDir)}-${randomUUID()}`,
    );
    try {
      await fs.mkdir(backupRoot, { recursive: true });
      await assertCanonicalPathWithinBase({
        baseDir: installBaseRealPath,
        candidatePath: backupPath,
        boundaryLabel: "install directory",
      });
      await assertInstallBaseStable({
        installBaseDir,
        expectedRealPath: installBaseRealPath,
      });
      if (params.authorizeMutation) {
        await params.authorizeMutation();
      }
      originalIdentity = await readDirectoryIdentity(canonicalTargetDir);
      await movePackageRoot(canonicalTargetDir, backupPath, {
        operation: "plugin backup",
        assertCaller: assertPersistentApply,
        onPublished: (receipt) => {
          published.backup = receipt;
        },
        sourceHardlinks,
        warn,
      });
      originalIdentity = undefined;
    } catch (err) {
      return await fail(`${params.copyErrorPrefix}: ${String(err)}`, err);
    }
  }

  if (published.backup && params.afterBackup) {
    try {
      const backupResult = await params.afterBackup(published.backup.path);
      if (!backupResult.ok) {
        const failed = await fail(backupResult.error);
        return { ...backupResult, ...failed };
      }
    } catch (err) {
      return await fail(`backup validation failed: ${String(err)}`, err);
    }
  }

  try {
    await assertInstallBaseStable({
      installBaseDir,
      expectedRealPath: installBaseRealPath,
    });
    if (params.authorizeMutation) {
      await params.authorizeMutation();
    }
    const publication = params.publishDependenciesOnly
      ? path.join(stageDir, "node_modules")
      : stageDir;
    await movePackageRoot(publication, canonicalTargetDir, {
      operation: "plugin install",
      assertCaller: assertPersistentApply,
      onPublished: (receipt) => {
        published.install = receipt;
      },
      sourceHardlinks,
      warn,
    });
    if (params.publishDependenciesOnly) {
      await fs.rm(stageDir, { recursive: true, force: true });
    }
    stageDir = null;
  } catch (err) {
    return await fail(`${params.copyErrorPrefix}: ${String(err)}`, err);
  }

  if (published.backup) {
    try {
      await assertInstallBaseStable({
        installBaseDir,
        expectedRealPath: installBaseRealPath,
      });
    } catch (err) {
      if (isInstallBaseChangedError(err)) {
        params.logger?.warn?.(INSTALL_BASE_CHANGED_BACKUP_WARNING);
      }
      if (deferCommit) {
        return await fail(`${params.copyErrorPrefix}: ${String(err)}`, err);
      }
      published.backup = null;
    }
  }
  if (published.backup && !deferCommit) {
    await removeInstallTree({
      directory: published.backup.path,
      identity: published.backup,
      assertOwner: assertPersistentApply,
      bestEffort: true,
    });
  }
  if (!deferCommit) {
    return { ok: true };
  }
  let settlement: Promise<void> | undefined;
  const settle = (
    apply: (assertCurrent: () => void) => Promise<void>,
    settlementAssertCurrent?: () => void,
  ) => {
    settlement ??= Promise.resolve()
      .then(() => {
        const assertCurrent = () => assertSettlementOwned(settlementAssertCurrent);
        assertCurrent();
        return apply(assertCurrent);
      })
      .catch((error: unknown) => {
        settlement = undefined;
        throw error;
      });
    return settlement;
  };
  return attachPackageDirInstallTransaction(
    { ok: true },
    {
      commit: (assertCurrent) =>
        settle(async (assertOwner) => {
          if (quarantine) {
            throw new Error("cannot commit an install after rollback has started");
          }
          assertOwner();
          if (published.backup) {
            await prepareSettlement();
            assertOwner();
            await removeInstallTree({
              directory: published.backup.path,
              identity: published.backup,
              assertOwner: () => assertRollbackOwned(assertOwner),
              bestEffort: true,
            });
          }
        }, assertCurrent),
      rollback: (assertCurrent) => settle(rollback, assertCurrent),
    },
  );
}
