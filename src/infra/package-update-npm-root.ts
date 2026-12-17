import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ignoreMissingPath } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import {
  createPackageIntegrityReader,
  type PackageDirectoryIdentity,
  type PackageRootIntegrityFingerprint,
  type PackageLauncherFingerprint,
  packageLauncherDifferences,
  packageIntegrityDifferences,
  PackageIntegrityMismatchError,
} from "./package-update-integrity.js";
import { readCurrentGitUpdateRecovery } from "./update-runner-git-recovery.js";

async function captureNpmLinkedGitRecovery(
  packageRoot: string,
  link: Extract<PackageRootIntegrityFingerprint, { kind: "link" }>,
  timeoutMs?: number,
): Promise<(() => Promise<void>) | undefined> {
  const target = path.resolve(path.dirname(packageRoot), link.target);
  const recovery = await readCurrentGitUpdateRecovery(target, timeoutMs);
  if (!recovery.serviceRestartSafe || !recovery.buildId) {
    return undefined;
  }
  const root = await fs.realpath(target);
  const identity = await fs.stat(root, { bigint: true });
  if (identity.ino === 0n || (process.platform === "win32" && identity.dev === 0n)) {
    return undefined;
  }
  return async () => {
    const currentIdentity = await fs.stat(root, { bigint: true });
    const current = await readCurrentGitUpdateRecovery(root, timeoutMs);
    const verifiedIdentity = await fs.stat(root, { bigint: true });
    if (
      (await fs.realpath(target)) !== root ||
      currentIdentity.dev !== identity.dev ||
      currentIdentity.ino !== identity.ino ||
      verifiedIdentity.dev !== identity.dev ||
      verifiedIdentity.ino !== identity.ino ||
      !current.serviceRestartSafe ||
      current.buildId !== recovery.buildId ||
      current.version !== recovery.version
    ) {
      throw new Error("Previous Git runtime changed; automatic rollback was refused.");
    }
  };
}

export async function createNpmPackageRootLinkLifecycle(params: {
  liveRoot: string;
  backupRoot: string;
  fingerprint: Extract<PackageRootIntegrityFingerprint, { kind: "link" }>;
  timeoutMs?: number;
}) {
  const verifyRuntime = await captureNpmLinkedGitRecovery(
    params.liveRoot,
    params.fingerprint,
    params.timeoutMs,
  );
  const assertUnchanged = async (root: string) => {
    const actual = await createPackageIntegrityReader(params.timeoutMs).rootEntry(
      root,
      params.liveRoot,
      "link",
    );
    if (!isDeepStrictEqual(actual, params.fingerprint)) {
      throw new Error("Npm package link changed before activation or retirement");
    }
  };
  return {
    verifyRuntime,
    async assertLiveUnchanged() {
      await assertUnchanged(params.liveRoot);
      await verifyRuntime?.();
    },
    async acquire(): Promise<{ acquired: true } | { acquired: false; error: string }> {
      await fs.rename(params.liveRoot, params.backupRoot);
      try {
        await assertUnchanged(params.backupRoot);
        return { acquired: true };
      } catch (error) {
        return {
          acquired: false,
          error: `Npm package link backup refused: ${formatErrorMessage(error)}; moved entry retained at ${params.backupRoot}; inspect it before manual recovery`,
        };
      }
    },
    async retire(assertCurrent = () => {}): Promise<{ message: string; obsolete: boolean } | null> {
      let removalAttempted = false;
      try {
        assertCurrent();
        await assertUnchanged(params.backupRoot);
        assertCurrent();
        removalAttempted = true;
        await fs.unlink(params.backupRoot);
        return null;
      } catch (error) {
        assertCurrent();
        const obsolete =
          removalAttempted &&
          (await assertUnchanged(params.backupRoot).then(
            () => true,
            () => false,
          ));
        assertCurrent();
        return {
          message: `Could not retire retained npm package link: ${formatErrorMessage(error)}; backup retained at ${params.backupRoot}`,
          obsolete,
        };
      }
    },
  };
}

export async function restoreInterruptedNpmPackageRootLink(
  globalRoot: string,
  liveRoot: string,
  checkout: string,
  dryRun: boolean,
): Promise<string | undefined> {
  const names = await fs.readdir(globalRoot).catch((error: unknown) => ignoreMissingPath(error));
  const owner = await fs.realpath(checkout);
  for (const name of (names ?? []).filter((entry) =>
    /^\.openclaw\.package-backup-\d+-\d+$/u.test(entry),
  )) {
    const backup = path.join(globalRoot, name);
    const entry = await fs.lstat(backup).catch((error: unknown) => ignoreMissingPath(error));
    if (entry?.isSymbolicLink() && (await fs.realpath(backup).catch(() => null)) === owner) {
      if (!dryRun) {
        await fs.rename(backup, liveRoot);
      }
      return backup;
    }
  }
  return undefined;
}

export async function verifyRetainedNpmRootRecovery(
  params: {
    root: string;
    hadPackage: boolean;
    previousRoot: PackageRootIntegrityFingerprint | undefined;
    previousIdentity?: PackageDirectoryIdentity;
    targetSwapRoot: string;
    shims: readonly {
      destination: string;
      backup: string | null;
      fingerprint?: PackageLauncherFingerprint;
    }[];
  },
  timeoutMs?: number,
  verifyGitRuntime?: () => Promise<void>,
): Promise<void> {
  const { root, hadPackage, previousRoot, targetSwapRoot, shims } = params;
  const reader = createPackageIntegrityReader(timeoutMs);
  const actual =
    hadPackage && previousRoot
      ? await reader.rootEntry(root, targetSwapRoot, previousRoot.kind)
      : undefined;
  if (
    hadPackage &&
    (previousRoot
      ? !isDeepStrictEqual(actual, previousRoot)
      : !params.previousIdentity ||
        !isDeepStrictEqual(await reader.directoryIdentity(root), params.previousIdentity))
  ) {
    throw new PackageIntegrityMismatchError(
      `Package rollback verification failed: retained package ${previousRoot?.kind === "link" ? "link" : "tree"} changed at ${root}. Inspect this backup and resolve the changes before retrying recovery.`,
      previousRoot?.kind === "directory" && actual?.kind === "directory"
        ? packageIntegrityDifferences(previousRoot.tree, actual.tree)
        : [],
    );
  }
  for (const shim of shims) {
    if (
      shim.backup &&
      (!shim.fingerprint ||
        packageLauncherDifferences(shim.fingerprint, await reader.launcher(shim.backup)).length > 0)
    ) {
      throw new Error(`Package rollback verification failed: launcher ${shim.destination} changed`);
    }
  }
  await verifyGitRuntime?.();
}
