import fs from "node:fs/promises";
import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { isPathInside } from "./path-guards.js";

export {
  assertCanonicalPathWithinBase,
  resolveSafeInstallDir,
  safeDirName,
  safePathSegmentHashed,
} from "@openclaw/fs-safe/advanced";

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

export function findInstallSourceOverlap(params: {
  sourceDir?: string;
  sourceArchivePath?: string;
  targetDir: string;
  stageParentDir?: string;
}): string | undefined {
  const canonicalTargetDir = resolvePathViaExistingAncestorSync(path.resolve(params.targetDir));
  for (const [label, sourcePath] of [
    ["install source", params.sourceDir],
    ["install archive", params.sourceArchivePath],
  ] as const) {
    if (!sourcePath) {
      continue;
    }
    const canonicalSourcePath = resolvePathViaExistingAncestorSync(path.resolve(sourcePath));
    if (isPathInside(canonicalTargetDir, canonicalSourcePath)) {
      return `${label} (${sourcePath}) overlaps the install target (${params.targetDir})`;
    }
  }
  if (params.sourceDir && params.stageParentDir) {
    const canonicalSourceDir = resolvePathViaExistingAncestorSync(path.resolve(params.sourceDir));
    const canonicalStageParentDir = resolvePathViaExistingAncestorSync(
      path.resolve(params.stageParentDir),
    );
    if (isPathInside(canonicalSourceDir, canonicalStageParentDir)) {
      return `install source (${params.sourceDir}) contains the install staging directory (${params.stageParentDir})`;
    }
  }
  return undefined;
}
