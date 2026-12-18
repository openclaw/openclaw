import fs from "node:fs/promises";
import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { isPathInside, isPathStrictlyInside } from "./path-guards.js";

export {
  assertCanonicalPathWithinBase,
  resolveSafeInstallDir,
  safeDirName,
  safePathSegmentHashed,
} from "@openclaw/fs-safe/advanced";

// Both target discovery and the transaction can create the staging parent.
export function assertInstallStagingOutsideSource(sourceDir: string | undefined, parent: string) {
  if (
    sourceDir &&
    isPathInside(
      resolvePathViaExistingAncestorSync(sourceDir),
      resolvePathViaExistingAncestorSync(parent),
    )
  ) {
    throw new Error(
      "Install source contains the staging directory. Move the source to a separate folder.",
    );
  }
}

export function assertInstallInputsPreserved(params: {
  targetDir: string;
  sourceDir?: string;
  sourceInputPath?: string;
}) {
  const target = resolvePathViaExistingAncestorSync(params.targetDir);
  for (const input of [params.sourceDir, params.sourceInputPath]) {
    if (!input) {
      continue;
    }
    // A whole-directory reinstall stages all contents first. Nested inputs would
    // instead disappear with the backup. Protect both a link and its referent.
    if (
      isPathStrictlyInside(params.targetDir, input) ||
      isPathStrictlyInside(target, resolvePathViaExistingAncestorSync(input)) ||
      isPathStrictlyInside(
        target,
        path.join(resolvePathViaExistingAncestorSync(path.dirname(input)), path.basename(input)),
      )
    ) {
      throw new Error(
        "Install source is inside the install directory. Move it outside before reinstalling.",
      );
    }
  }
}

export function unscopedPackageName(name: string): string {
  const trimmed = name.trim();
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export function packageNameMatchesId(packageName: string, id: string): boolean {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return false;
  }

  const trimmedPackageName = packageName.trim();
  if (!trimmedPackageName) {
    return false;
  }

  return trimmedId === trimmedPackageName || trimmedId === unscopedPackageName(trimmedPackageName);
}

export const INSTALL_TRANSACTION_DIR_PREFIX = ".openclaw-install-";

export const INSTALL_BASE_CHANGED_ERROR_MESSAGE = "install base directory changed during install";

export async function assertInstallBaseStable(params: {
  installBaseDir: string;
  expectedRealPath: string;
}): Promise<void> {
  const baseStat = await fs.stat(params.installBaseDir);
  if (!baseStat.isDirectory()) {
    throw new Error(INSTALL_BASE_CHANGED_ERROR_MESSAGE);
  }
  const currentRealPath = await fs.realpath(params.installBaseDir);
  if (currentRealPath !== params.expectedRealPath) {
    throw new Error(INSTALL_BASE_CHANGED_ERROR_MESSAGE);
  }
}

export async function resolveInstallPublishTarget(params: {
  installBaseDir: string;
  targetDir: string;
}): Promise<{ installBaseRealPath: string; canonicalTargetDir: string }> {
  const installBaseResolved = path.resolve(params.installBaseDir);
  const targetResolved = path.resolve(params.targetDir);
  const targetRelativePath = path.relative(installBaseResolved, targetResolved);
  if (
    !targetRelativePath ||
    targetRelativePath === ".." ||
    targetRelativePath.startsWith(`..${path.sep}`)
  ) {
    throw new Error("invalid install target path");
  }
  const installBaseRealPath = await fs.realpath(params.installBaseDir);
  return {
    installBaseRealPath,
    canonicalTargetDir: path.join(installBaseRealPath, targetRelativePath),
  };
}
