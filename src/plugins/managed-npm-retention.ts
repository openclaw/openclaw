import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { safePathSegmentHashed } from "../infra/install-safe-path.js";
import { statIfExists } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import {
  isPluginNpmProjectDir,
  resolveDefaultPluginNpmDir,
  resolvePluginNpmProjectsDir,
} from "./install-paths.js";
import { RETAINED_MANAGED_NPM_KEEP_FILES_REASON } from "./managed-npm-retention-contract.js";
import { listPluginNpmProjectCandidatesSync } from "./npm-project-roots.js";

const RETAINED_MANAGED_NPM_INSTALL_MARKER_DIR = ".openclaw-retained-npm-installs";

export async function hasRetainedManagedNpmInstallCandidates(
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const npmDir = resolveDefaultPluginNpmDir(env);
  for (const projectRoot of [npmDir, ...listPluginNpmProjectCandidatesSync(npmDir)]) {
    try {
      if (
        (await fs.promises.readdir(path.join(projectRoot, RETAINED_MANAGED_NPM_INSTALL_MARKER_DIR)))
          .length > 0
      ) {
        return true;
      }
    } catch (error) {
      ignoreMissingPath(error);
    }
  }
  return false;
}

function markerPreservesPackageFiles(markerPath: string): boolean {
  const marker: unknown = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  return isRecord(marker) && marker.reason === RETAINED_MANAGED_NPM_KEEP_FILES_REASON;
}

export function resolveRetainedManagedNpmInstallPackageInfo(packageDir: string): {
  packageName: string;
  projectRoot: string;
  markerPath: string;
} | null {
  const resolvedPackageDir = path.resolve(packageDir);
  const packageBase = path.basename(resolvedPackageDir);
  const parentDir = path.dirname(resolvedPackageDir);
  const parentBase = path.basename(parentDir);
  const scopedPackage = parentBase.startsWith("@");
  const nodeModulesRoot = scopedPackage ? path.dirname(parentDir) : parentDir;
  if (path.basename(nodeModulesRoot) !== "node_modules") {
    return null;
  }
  const packageName = scopedPackage ? `${parentBase}/${packageBase}` : packageBase;
  if (!packageBase || packageBase === "." || !packageName.trim()) {
    return null;
  }
  const projectRoot = path.dirname(nodeModulesRoot);
  return {
    packageName,
    projectRoot,
    markerPath: path.join(
      projectRoot,
      RETAINED_MANAGED_NPM_INSTALL_MARKER_DIR,
      `${safePathSegmentHashed(packageName)}.json`,
    ),
  };
}

export function resolveRetainedManagedNpmInstallMarkerPath(packageDir: string): string {
  const info = resolveRetainedManagedNpmInstallPackageInfo(packageDir);
  if (!info) {
    throw new Error("retained npm install marker requires a node_modules package directory");
  }
  return info.markerPath;
}

export function hasRetainedManagedNpmInstallMarker(packageDir: string): boolean {
  const info = resolveRetainedManagedNpmInstallPackageInfo(packageDir);
  return info ? fs.existsSync(info.markerPath) : false;
}

export function hasRetainedManagedNpmKeepFilesMarker(packageDir: string): boolean {
  const info = resolveRetainedManagedNpmInstallPackageInfo(packageDir);
  if (!info || !fs.existsSync(info.markerPath)) {
    return false;
  }
  try {
    return markerPreservesPackageFiles(info.markerPath);
  } catch {
    // An unreadable marker cannot prove the files may be deleted.
    return true;
  }
}

export async function clearRetainedManagedNpmInstallMarker(
  packageDir: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<boolean> {
  const info = resolveRetainedManagedNpmInstallPackageInfo(packageDir);
  if (!info) {
    return false;
  }
  await assertCurrent?.();
  try {
    await fs.promises.rm(info.markerPath, { force: true });
  } catch (error) {
    await assertCurrent?.();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  await assertCurrent?.();
  try {
    await fs.promises.rmdir(path.dirname(info.markerPath));
  } catch {
    await assertCurrent?.();
  }
  return true;
}

export async function markRetainedManagedNpmInstall(params: {
  packageDir: string;
  pluginId: string;
  reason: string;
  assertCurrent?: () => void | Promise<void>;
  beforeWrite?: (contents: string) => void | Promise<void>;
}): Promise<boolean> {
  const info = resolveRetainedManagedNpmInstallPackageInfo(params.packageDir);
  if (!info) {
    return false;
  }
  const stat = await statIfExists(params.packageDir);
  if (!stat?.isDirectory()) {
    return false;
  }
  await params.assertCurrent?.();
  await fs.promises.mkdir(path.dirname(info.markerPath), { recursive: true });
  const contents = `${JSON.stringify(
    {
      version: 1,
      pluginId: params.pluginId,
      retainedAt: new Date().toISOString(),
      reason: params.reason,
    },
    null,
    2,
  )}\n`;
  await params.beforeWrite?.(contents);
  await params.assertCurrent?.();
  await fs.promises.writeFile(info.markerPath, contents, "utf8");
  return true;
}

export async function restoreRetainedManagedNpmInstallMarkers(params: {
  clearedMarkerSnapshots: Array<{ markerPath: string; contents: string }>;
  createdMarkerPaths: string[];
  assertCurrent: () => void | Promise<void>;
}): Promise<void> {
  for (const snapshot of params.clearedMarkerSnapshots) {
    await params.assertCurrent();
    await fs.promises.mkdir(path.dirname(snapshot.markerPath), { recursive: true });
    await params.assertCurrent();
    await fs.promises.writeFile(snapshot.markerPath, snapshot.contents, "utf8");
  }
  for (const markerPath of params.createdMarkerPaths) {
    await params.assertCurrent();
    await fs.promises.rm(markerPath, { force: true });
  }
}

export async function clearActiveRetainedManagedNpmInstallMarkers(
  nextInstallRecords: Record<string, PluginInstallRecord>,
  clearedMarkers: Array<{ markerPath: string; contents: string }>,
  prepareEffect: () => Promise<void>,
): Promise<void> {
  for (const record of Object.values(nextInstallRecords)) {
    if (record.source !== "npm" || !record.installPath?.trim()) {
      continue;
    }
    let markerPath: string;
    try {
      markerPath = resolveRetainedManagedNpmInstallMarkerPath(record.installPath);
    } catch {
      continue;
    }
    let contents: string;
    try {
      contents = await fs.promises.readFile(markerPath, "utf8");
    } catch (error) {
      ignoreMissingPath(error);
      continue;
    }
    clearedMarkers.push({ markerPath, contents });
    await clearRetainedManagedNpmInstallMarker(record.installPath, prepareEffect);
  }
}

function listManagedNpmPackageDirs(npmRoot: string): string[] {
  const nodeModulesDir = path.join(npmRoot, "node_modules");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return entries.flatMap((entry) => {
    if (!entry.isDirectory()) {
      return [];
    }
    if (!entry.name.startsWith("@")) {
      return [path.join(nodeModulesDir, entry.name)];
    }
    return fs
      .readdirSync(path.join(nodeModulesDir, entry.name), { withFileTypes: true })
      .filter((scopedEntry) => scopedEntry.isDirectory())
      .map((scopedEntry) => path.join(nodeModulesDir, entry.name, scopedEntry.name));
  });
}

function isOwnedManagedNpmProject(params: {
  markerNames: ReadonlySet<string>;
  npmDir: string;
  projectRoot: string;
}): boolean {
  return listManagedNpmPackageDirs(params.projectRoot).some((packageDir) => {
    const info = resolveRetainedManagedNpmInstallPackageInfo(packageDir);
    return Boolean(
      info &&
      params.markerNames.has(path.basename(info.markerPath)) &&
      isPluginNpmProjectDir({
        npmDir: params.npmDir,
        packageName: info.packageName,
        projectDir: params.projectRoot,
      }),
    );
  });
}

async function cleanupRetainedLegacyNpmPackages(params: {
  npmRoot: string;
  activeInstallPaths: string[];
  assertCurrent?: () => void | Promise<void>;
  onError?: (error: unknown, projectRoot: string) => void;
}): Promise<number> {
  let removed = 0;
  for (const packageDir of listManagedNpmPackageDirs(params.npmRoot)) {
    try {
      if (
        !hasRetainedManagedNpmInstallMarker(packageDir) ||
        markerPreservesPackageFiles(resolveRetainedManagedNpmInstallMarkerPath(packageDir)) ||
        params.activeInstallPaths.some((installPath) => isPathInside(packageDir, installPath))
      ) {
        continue;
      }
      await params.assertCurrent?.();
      await fs.promises.rm(packageDir, { recursive: true, force: true });
      await clearRetainedManagedNpmInstallMarker(packageDir, params.assertCurrent);
      removed += 1;
    } catch (error) {
      params.onError?.(error, packageDir);
    }
  }
  return removed;
}

export async function cleanupRetainedManagedNpmInstallGenerations(
  params: {
    activeInstallPaths?: Iterable<string>;
    env?: NodeJS.ProcessEnv;
    npmDir?: string;
    onError?: (error: unknown, projectRoot: string) => void;
    assertCurrent?: () => void | Promise<void>;
  } = {},
): Promise<number> {
  const npmDir = params.npmDir ?? resolveDefaultPluginNpmDir(params.env);
  const projectsDir = resolvePluginNpmProjectsDir(npmDir);
  const activeInstallPaths = Array.from(params.activeInstallPaths ?? [], (installPath) =>
    path.resolve(installPath),
  );
  let removed = 0;
  for (const projectRoot of [npmDir, ...listPluginNpmProjectCandidatesSync(npmDir)]) {
    if (path.resolve(projectRoot) === path.resolve(npmDir)) {
      removed += await cleanupRetainedLegacyNpmPackages({
        npmRoot: projectRoot,
        activeInstallPaths,
        assertCurrent: params.assertCurrent,
        onError: params.onError,
      });
      continue;
    }
    const markerDir = path.join(projectRoot, RETAINED_MANAGED_NPM_INSTALL_MARKER_DIR);
    let markerEntries: fs.Dirent[];
    try {
      markerEntries = fs
        .readdirSync(markerDir, { withFileTypes: true })
        .filter((entry) => entry.isFile());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      params.onError?.(error, projectRoot);
      continue;
    }
    try {
      if (
        markerEntries.length === 0 ||
        markerEntries.some((entry) =>
          markerPreservesPackageFiles(path.join(markerDir, entry.name)),
        ) ||
        !isPathInside(projectsDir, projectRoot) ||
        !isOwnedManagedNpmProject({
          markerNames: new Set(markerEntries.map((entry) => entry.name)),
          npmDir,
          projectRoot,
        }) ||
        activeInstallPaths.some((installPath) => isPathInside(projectRoot, installPath))
      ) {
        continue;
      }
      await params.assertCurrent?.();
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      params.onError?.(error, projectRoot);
    }
  }
  return removed;
}
