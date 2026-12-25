import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveIsNixMode } from "../config/paths.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { isRootFileMissingFailure } from "../infra/boundary-file-read.js";
import { hasErrnoCode } from "../infra/errno.js";
import { INSTALL_TRANSACTION_DIR_PREFIX } from "../infra/install-safe-path.js";
import { resolveUserPath } from "../utils.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { detectBundleManifestFormat, loadBundleManifest } from "./bundle-manifest.js";
import {
  hasUsableBundledPluginTree,
  isPluginInPackageBundledRoots,
  resolveBundledPluginsDir,
  resolveSourceCheckoutDependencyDiagnostic,
} from "./bundled-dir.js";
import { buildLegacyBundledRootPath } from "./bundled-load-path-aliases.js";
import { listBundledSourceOverlayDirs } from "./bundled-source-overlays.js";
import {
  isPluginCandidateInstallOwnerAmbiguous,
  recordPluginCandidateInstallOwner,
  resolvePluginCandidateInstallOwner,
} from "./candidate-install-owner.js";
import {
  inspectPluginLoadPath,
  pluginPathFailureDiagnostic,
  shouldSkipIncompatiblePackagePluginApi,
} from "./discovery-availability.js";
import { addMissingRequiredPluginDiagnostics } from "./discovery-required-plugins.js";
import type {
  ConfiguredPluginDiscoveryParams,
  PluginCandidate,
  PluginDirectoryDiscoveryParams,
  PluginDiscoveryResult,
} from "./discovery.types.js";
import {
  isTrustedNixStorePluginRoot,
  shouldRejectHardlinkedPluginFiles,
} from "./hardlink-policy.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import type { PluginBundleFormat, PluginDiagnostic, PluginFormat } from "./manifest-types.js";
import {
  DEFAULT_PLUGIN_ENTRY_CANDIDATES,
  getPackageManifestMetadata,
  loadPluginManifest,
  resolvePackageExtensionEntries,
  type PackageManifest,
} from "./manifest.js";
import {
  preparePackEntryIds,
  resolvePackageRuntimeExtensions,
  resolvePackageSetupSource,
  type PackEntryIdHints,
} from "./package-entry-resolution.js";
import { PUBLIC_SURFACE_SOURCE_EXTENSIONS } from "./package-entrypoints.js";
import { formatPosixMode, isPathInside } from "./path-safety.js";
import {
  parsePluginCacheJson,
  pluginCacheExistsSync,
  pluginCacheRealpathSync,
  pluginCacheStatSync,
  readPluginCacheDirectory,
  refreshPluginCacheStat,
  readPluginCacheFile,
} from "./plugin-cache-files.js";
import type { PluginDirectoryEntry } from "./plugin-cache-files.types.js";
import { getPluginCache } from "./plugin-cache.js";
import { tracePluginLifecyclePhase } from "./plugin-lifecycle-trace.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import { groupPluginRecords } from "./record-groups.js";
import { resolvePluginSourceRoots, type PluginSourceRoots } from "./roots.js";
import { normalizePluginDependencySpecs } from "./status-dependencies-core.js";

export type { PluginCandidate, PluginDiscoveryResult } from "./discovery.types.js";

const SCANNED_DIRECTORY_IGNORE_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".turbo",
  ".yarn",
  ".yarn-cache",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);
type PluginDiscoveryRootScope = "all" | "bundled";

function currentUid(): number | null {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return null;
  }
  return process.getuid();
}

type CandidateBlockIssue = Omit<PluginDiagnostic, "level" | "pluginId">;

function checkSourceEscapesRoot(params: {
  source: string;
  rootDir: string;
}): CandidateBlockIssue | null {
  const sourceRealPath = pluginCacheRealpathSync(params.source);
  const rootRealPath = pluginCacheRealpathSync(params.rootDir);
  if (!sourceRealPath || !rootRealPath) {
    return null;
  }
  if (isPathInside(rootRealPath, sourceRealPath)) {
    return null;
  }
  return {
    source: params.source,
    message: `blocked plugin candidate: source escapes plugin root (${params.source} -> ${sourceRealPath}; root=${rootRealPath})`,
  };
}

function checkPathStatAndPermissions(params: {
  env: NodeJS.ProcessEnv;
  source: string;
  rootDir: string;
  origin: PluginOrigin;
  uid: number | null;
}): CandidateBlockIssue | null {
  if (process.platform === "win32") {
    return null;
  }
  const pathsToCheck = [params.rootDir, params.source];
  const seen = new Set<string>();
  for (const targetPath of pathsToCheck) {
    const normalized = path.resolve(targetPath);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    let stat;
    try {
      stat = pluginCacheStatSync(targetPath, true);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        return pluginPathFailureDiagnostic(targetPath, params.origin, error);
      }
    }
    if (!stat) {
      return {
        source: targetPath,
        message: `blocked plugin candidate: cannot stat path (${targetPath})`,
      };
    }
    let modeBits = stat.mode & 0o777;
    if (
      (modeBits & 0o002) !== 0 &&
      params.origin === "bundled" &&
      getPluginCache().discoveryPermissionPolicy === "repair"
    ) {
      try {
        fs.chmodSync(targetPath, modeBits & ~0o022);
        const repairedStat = refreshPluginCacheStat(targetPath);
        if (!repairedStat) {
          return {
            source: targetPath,
            message: `blocked plugin candidate: cannot stat path (${targetPath})`,
          };
        }
        stat = repairedStat;
        modeBits = repairedStat.mode & 0o777;
      } catch {}
    }
    if ((modeBits & 0o002) !== 0) {
      return {
        source: targetPath,
        message: `blocked plugin candidate: world-writable path (${targetPath}, mode=${formatPosixMode(modeBits)})`,
      };
    }
    if (
      params.origin !== "bundled" &&
      params.uid !== null &&
      typeof stat.uid === "number" &&
      stat.uid !== params.uid &&
      stat.uid !== 0 &&
      !isTrustedNixStorePluginRoot({ rootDir: params.rootDir, env: params.env })
    ) {
      return {
        source: targetPath,
        message: `blocked plugin candidate: suspicious ownership (${targetPath}, uid=${stat.uid}, expected uid=${params.uid} or root)`,
      };
    }
  }
  return null;
}

function isExtensionFile(filePath: string): boolean {
  const ext = path.extname(filePath);
  if (!PUBLIC_SURFACE_SOURCE_EXTENSIONS.some((extension) => extension === ext)) {
    return false;
  }
  if (/\.d\.[cm]?ts$/.test(filePath)) {
    return false;
  }
  const baseName = normalizeLowercaseStringOrEmpty(path.basename(filePath));
  return !baseName.includes(".test.");
}

function shouldIgnoreScannedDirectory(dirName: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(dirName);
  return (
    !normalized ||
    SCANNED_DIRECTORY_IGNORE_NAMES.has(normalized) ||
    normalized.startsWith(INSTALL_TRANSACTION_DIR_PREFIX) ||
    normalized.endsWith(".bak") ||
    normalized.includes(".backup-") ||
    normalized.includes(".disabled")
  );
}

function resolvesToSameDirectory(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) {
    return false;
  }
  const leftRealPath = pluginCacheRealpathSync(left);
  const rightRealPath = pluginCacheRealpathSync(right);
  if (leftRealPath && rightRealPath) {
    return leftRealPath === rightRealPath;
  }
  return path.resolve(left) === path.resolve(right);
}

function mergeCandidateInstallOwner(
  existing: PluginCandidate,
  candidateOwner: string | undefined,
  candidateOwnerAmbiguous: boolean,
): void {
  const existingOwner = resolvePluginCandidateInstallOwner(existing);
  const ownerConflict = existingOwner && candidateOwner && existingOwner !== candidateOwner;
  if (
    isPluginCandidateInstallOwnerAmbiguous(existing) ||
    candidateOwnerAmbiguous ||
    ownerConflict
  ) {
    recordPluginCandidateInstallOwner(existing, undefined, true);
  } else if (candidateOwner) {
    recordPluginCandidateInstallOwner(existing, candidateOwner);
  }
}

type InstalledPluginRecordPath = {
  path: string;
  requireBuiltRuntimeEntry: boolean;
  installOwner?: string;
  installOwnerAmbiguous?: true;
};

function prepareInstalledPluginPaths(
  installRecords: Record<string, PluginInstallRecord> | undefined,
  env: NodeJS.ProcessEnv,
  diagnostics: PluginDiagnostic[],
) {
  const byPath = new Map<string, InstalledPluginRecordPath>();
  const installedPluginDirKeys = new Set<string>();
  const managedPluginDirs = new Set<string>();
  const resolveRecordPath = (rawPath: string | undefined) =>
    typeof rawPath === "string" && rawPath.trim() ? resolveUserPath(rawPath, env) : undefined;
  for (const [installOwner, record] of Object.entries(installRecords ?? {})) {
    const installPath = resolveRecordPath(record.installPath);
    const sourcePath = resolveRecordPath(record.sourcePath);
    // Archived sources may be unavailable; only the selected location owns discovery.
    const resolved = installPath ?? sourcePath;
    const present = new Set<string>();
    for (const recordedPath of [installPath, sourcePath]) {
      if (!recordedPath) {
        continue;
      }
      try {
        if (!pluginCacheStatSync(recordedPath, recordedPath === resolved)) {
          continue;
        }
        present.add(recordedPath);
        const key = resolveManagedPluginDirKey(recordedPath);
        if (key) {
          managedPluginDirs.add(key);
        }
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
          diagnostics.push(pluginPathFailureDiagnostic(recordedPath, "global", error));
        }
      }
    }
    if (!resolved || !present.has(resolved)) {
      continue;
    }
    const pathKey = pluginCacheRealpathSync(resolved) ?? path.resolve(resolved);
    const requireBuiltRuntimeEntry = !(
      record.source === "path" &&
      installPath &&
      sourcePath &&
      resolvesToSameDirectory(installPath, sourcePath)
    );
    const existing = byPath.get(pathKey);
    if (existing) {
      existing.requireBuiltRuntimeEntry ||= requireBuiltRuntimeEntry;
      if (existing.installOwner !== installOwner) {
        delete existing.installOwner;
        existing.installOwnerAmbiguous = true;
        diagnostics.push({
          level: "error",
          source: resolved,
          message:
            "multiple plugin install records claim the same package path; refresh or reinstall the package before using managed lifecycle actions",
        });
      }
    } else {
      byPath.set(pathKey, { path: resolved, requireBuiltRuntimeEntry, installOwner });
      const dirKey = resolveManagedPluginDirKey(resolved);
      if (dirKey) {
        installedPluginDirKeys.add(dirKey);
      }
    }
  }
  return { installedPaths: [...byPath.values()], installedPluginDirKeys, managedPluginDirs };
}

function resolveManagedPluginDirKey(installedPath: string): string | null {
  const stat = pluginCacheStatSync(installedPath);
  if (!stat) {
    return null;
  }
  const pluginDir = stat.isFile() ? path.dirname(installedPath) : installedPath;
  return pluginCacheRealpathSync(pluginDir) ?? path.resolve(pluginDir);
}

function isManagedPluginDir(params: {
  dir: string;
  realpath?: string;
  managedPluginDirs?: Set<string>;
}): boolean {
  if (!params.managedPluginDirs || params.managedPluginDirs.size === 0) {
    return false;
  }
  const key = params.realpath ?? pluginCacheRealpathSync(params.dir) ?? path.resolve(params.dir);
  return params.managedPluginDirs.has(key);
}

function readPackageManifest(params: {
  dir: string;
  rejectHardlinks: boolean;
  rootRealPath?: string;
  origin: PluginOrigin;
  diagnostics: PluginDiagnostic[];
}): PackageManifest | null {
  const file = readPluginCacheFile({
    rootDir: params.dir,
    ...(params.rootRealPath !== undefined ? { rootRealPath: params.rootRealPath } : {}),
    relativePath: "package.json",
    rejectHardlinks: params.rejectHardlinks,
  });
  if (!file.ok) {
    if (
      !(file.failure.reason === "path" && !file.failure.error) &&
      !isRootFileMissingFailure(file.failure)
    ) {
      params.diagnostics.push(
        pluginPathFailureDiagnostic(
          path.join(params.dir, "package.json"),
          params.origin,
          file.failure.error ?? file.failure,
        ),
      );
    }
    return null;
  }
  const parsed = parsePluginCacheJson(file);
  return parsed.ok && isRecord(parsed.value) ? (parsed.value as PackageManifest) : null;
}

function derivePackagePluginIdHint(packageName: unknown): string | undefined {
  const rawPackageName = normalizeOptionalString(packageName);
  if (!rawPackageName) {
    return undefined;
  }
  const unscoped = rawPackageName.slice(rawPackageName.lastIndexOf("/") + 1);
  for (const suffix of ["-provider", "-plugin"]) {
    if (unscoped.endsWith(suffix) && unscoped.length > suffix.length) {
      return unscoped.slice(0, -suffix.length);
    }
  }
  return normalizeOptionalString(unscoped);
}

function resolvePackEntryPackageId(params: {
  packageDir: string;
  manifest: PackageManifest | null;
  manifestId?: string;
}): string {
  return (
    normalizeOptionalString(params.manifestId) ??
    derivePackagePluginIdHint(params.manifest?.name) ??
    path.basename(params.packageDir)
  );
}

function resolveDeclaredPluginIds(params: {
  packageDir: string;
  manifest: PackageManifest | null;
  manifestId?: string;
  pluginIdHint: string;
  extensions: readonly string[];
}): PackEntryIdHints[] {
  if (params.extensions.length < 2) {
    return [{ idHint: params.pluginIdHint }];
  }
  const packageId = resolvePackEntryPackageId(params);
  const runtimeEntries = getPackageManifestMetadata(
    params.manifest ?? undefined,
  )?.runtimeExtensions;
  const runtimeIds = params.extensions.map((entry, index) => {
    const runtimeEntry =
      runtimeEntries?.length === params.extensions.length
        ? normalizeOptionalString(runtimeEntries[index])
        : undefined;
    return packageId + "/" + path.parse(runtimeEntry ?? entry).name;
  });
  const entryIds = preparePackEntryIds(packageId, params.extensions, runtimeIds);
  return params.extensions.map((entry, index) => entryIds(entry, runtimeIds[index] ?? packageId));
}

export function resolvePluginPackageEntries(
  params: Parameters<typeof resolvePackageRuntimeExtensions>[0] & { manifestId?: string },
): Array<PackEntryIdHints & { entryPath: string; source: string }> {
  const packageId = resolvePackEntryPackageId(params);
  const entryIdSources = groupPluginRecords(
    resolvePackageRuntimeExtensions(params),
    ({ source }) =>
      params.extensions.length > 1 ? packageId + "/" + path.parse(source).name : packageId,
  );
  const entryIds = preparePackEntryIds(packageId, params.extensions, entryIdSources.keys());
  const entries: ReturnType<typeof resolvePluginPackageEntries> = [];
  for (const [idHint, sources] of entryIdSources) {
    if (params.extensions.length > 1 && sources.length > 1) {
      params.diagnostics.push({
        level: "error",
        pluginId: idHint,
        source: params.sourceLabel,
        message:
          `plugin package entries collide on derived id "${idHint}" ` +
          `(${sources.map((entry) => path.relative(params.packageDir, entry.source)).join(", ")}); ` +
          "rename the entry files to unique basenames",
      });
      continue;
    }
    for (const entry of sources) {
      entries.push({ ...entry, ...entryIds(entry.entryPath, idHint) });
    }
  }
  return entries;
}

function isSourceCheckoutExtensionsDir(extensionsDir: string): boolean {
  const packageRoot = path.dirname(extensionsDir);
  return (
    pluginCacheExistsSync(path.join(packageRoot, ".git")) &&
    pluginCacheExistsSync(path.join(packageRoot, "pnpm-workspace.yaml")) &&
    pluginCacheExistsSync(path.join(packageRoot, "src")) &&
    hasUsableBundledPluginTree(extensionsDir)
  );
}

export function resolveBundledSourceCheckoutExtensionsDir(
  bundledRoot?: string,
): string | undefined {
  if (!bundledRoot) {
    return undefined;
  }
  const legacyRoot = buildLegacyBundledRootPath(bundledRoot);
  if (
    !legacyRoot ||
    !isPluginInPackageBundledRoots({
      rootDir: legacyRoot,
      packageRoot: path.dirname(legacyRoot),
    }) ||
    !isSourceCheckoutExtensionsDir(legacyRoot)
  ) {
    return undefined;
  }
  return legacyRoot;
}

function isHostBundledPluginRoot(dir: string, env: NodeJS.ProcessEnv): boolean {
  const bundledRoot = resolveBundledPluginsDir(env);
  const realDir = pluginCacheRealpathSync(dir) ?? path.resolve(dir);
  return [bundledRoot, resolveBundledSourceCheckoutExtensionsDir(bundledRoot)].some(
    (root) => root && isPathInside(pluginCacheRealpathSync(root) ?? path.resolve(root), realDir),
  );
}

function readChildDirectoryNames(
  dir: string | undefined,
  diagnostics: PluginDiagnostic[],
): Set<string> {
  if (!dir) {
    return new Set();
  }
  try {
    return new Set(
      sortUniqueStrings(
        readPluginCacheDirectory(dir)
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name),
      ),
    );
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
      diagnostics.push(pluginPathFailureDiagnostic(dir, "bundled", error));
    }
    return new Set();
  }
}

function readBundledDistOptOutDirectoryNames(
  sourceExtensionsDir: string | undefined,
  diagnostics: PluginDiagnostic[],
): Set<string> {
  const names = new Set<string>();
  if (!sourceExtensionsDir) {
    return names;
  }
  for (const name of readChildDirectoryNames(sourceExtensionsDir, diagnostics)) {
    const packageManifest = getPackageManifestMetadata(
      readPackageManifest({
        dir: path.join(sourceExtensionsDir, name),
        rejectHardlinks: false,
        origin: "bundled",
        diagnostics,
      }) ?? undefined,
    );
    if (packageManifest?.build?.bundledDist === false) {
      names.add(name);
    }
  }
  return names;
}

function createPluginScanner(env: NodeJS.ProcessEnv, inspectingPreviousArtifact = false) {
  const result: PluginDiscoveryResult = { candidates: [], diagnostics: [] };
  const { candidates, diagnostics } = result;
  const attemptedSources = new Map<string, PluginCandidate | undefined>();

  function collectResourceDeclarations(params: {
    dir: string;
    rootRealPath?: string;
    origin: PluginOrigin;
    pluginIdHint?: string;
  }) {
    const manifest = loadPluginManifest(
      params.dir,
      shouldRejectHardlinkedPluginFiles({ origin: params.origin, rootDir: params.dir, env }),
      params.rootRealPath,
    );
    if (!manifest.ok) {
      // Ordinary backup validates declarations only for registry-admitted candidates.
      // Retention still reports them when a missing runtime prevents admission.
      if (
        manifest.diagnosticCode &&
        (manifest.diagnosticCode !== "backup-resource-declaration-invalid" ||
          getPluginCache().discoveryPermissionPolicy === "preserve")
      ) {
        diagnostics.push({
          level: "error",
          code: manifest.diagnosticCode,
          pluginId: params.pluginIdHint ?? path.basename(params.dir),
          message: manifest.error,
          source: manifest.manifestPath,
        });
      }
      return manifest;
    }
    if (manifest.manifest.backupResources?.length) {
      // Retention cannot depend on whether an executable entry is installed.
      // Its fresh read-only scan must also preserve unsafe metadata for refusal.
      const issue =
        getPluginCache().discoveryPermissionPolicy === "preserve"
          ? checkPathStatAndPermissions({
              env,
              source: manifest.manifestPath,
              rootDir: params.rootRealPath ?? params.dir,
              origin: params.origin,
              uid: currentUid(),
            })
          : null;
      if (issue) {
        diagnostics.push({
          ...issue,
          level: "error",
          code: "plugin-manifest-inspection-failed",
          pluginId: manifest.manifest.id,
          message: `Cannot inspect plugin resource declaration: ${issue.message}`,
        });
      } else {
        (result.resourceDeclarations ??= []).push({
          pluginId: manifest.manifest.id,
          rootDir: params.dir,
          manifestPath: manifest.manifestPath,
          origin: params.origin,
          resources: manifest.manifest.backupResources,
        });
      }
    }
    return manifest;
  }

  function addCandidate(params: {
    idHint: string;
    effectivePluginId?: string;
    runtimeIdHint?: string;
    installOwner?: string;
    installOwnerAmbiguous?: true;
    diagnosticIdHint?: string;
    source: string;
    setupSource?: string;
    rootDir: string;
    origin: PluginOrigin;
    format?: PluginFormat;
    bundleFormat?: PluginBundleFormat;
    workspaceDir?: string;
    manifest?: PackageManifest | null;
    packageDir?: string;
    bundledManifestId?: string;
    bundledManifestPath?: string;
    requiredPluginIds?: string[];
    requiredPluginSource?: string;
  }) {
    const resolved = path.resolve(params.source);
    if (attemptedSources.has(resolved)) {
      const existing = attemptedSources.get(resolved);
      if (existing) {
        mergeCandidateInstallOwner(
          existing,
          params.installOwner,
          params.installOwnerAmbiguous === true,
        );
      }
      return;
    }
    const resolvedRoot = pluginCacheRealpathSync(params.rootDir) ?? path.resolve(params.rootDir);
    const issue =
      checkSourceEscapesRoot({ source: resolved, rootDir: resolvedRoot }) ??
      checkPathStatAndPermissions({
        env,
        source: resolved,
        rootDir: resolvedRoot,
        origin: params.origin,
        uid: currentUid(),
      });
    if (issue) {
      diagnostics.push({
        level: "warn",
        ...(params.idHint
          ? {
              pluginId: params.idHint,
              rejectedPlugins: [
                {
                  id: params.idHint,
                  ...(params.runtimeIdHint ? { runtimeIdHint: params.runtimeIdHint } : {}),
                  origin: params.origin,
                },
              ],
            }
          : {}),
        ...issue,
      });
      attemptedSources.set(resolved, undefined);
      return;
    }
    const manifest = params.manifest ?? null;
    const packageManifest = getPackageManifestMetadata(manifest ?? undefined);
    const packageDependencies = normalizePluginDependencySpecs({
      dependencies: manifest?.dependencies,
      optionalDependencies: manifest?.optionalDependencies,
    });
    const candidate = {
      idHint: params.idHint,
      ...(params.effectivePluginId ? { effectivePluginId: params.effectivePluginId } : {}),
      ...(params.runtimeIdHint ? { runtimeIdHint: params.runtimeIdHint } : {}),
      ...(params.diagnosticIdHint && params.diagnosticIdHint !== params.idHint
        ? { diagnosticIdHint: params.diagnosticIdHint }
        : {}),
      source: resolved,
      setupSource: params.setupSource,
      rootDir: resolvedRoot,
      origin: params.origin,
      format: params.format ?? "openclaw",
      bundleFormat: params.bundleFormat,
      workspaceDir: params.workspaceDir,
      packageName: normalizeOptionalString(manifest?.name),
      packageVersion: normalizeOptionalString(manifest?.version),
      packageDescription: normalizeOptionalString(manifest?.description),
      packageDir: params.packageDir,
      packageManifest,
      packageDependencies: packageDependencies.dependencies,
      packageOptionalDependencies: packageDependencies.optionalDependencies,
      rawPackageManifest: manifest ?? undefined,
      bundledManifestId: params.bundledManifestId,
      bundledManifestPath: params.bundledManifestPath,
      ...(params.requiredPluginIds && params.requiredPluginIds.length > 0
        ? { requiredPluginIds: params.requiredPluginIds }
        : {}),
      ...(params.requiredPluginSource ? { requiredPluginSource: params.requiredPluginSource } : {}),
    } satisfies PluginCandidate & PackEntryIdHints;
    recordPluginCandidateInstallOwner(
      candidate,
      params.installOwner,
      params.installOwnerAmbiguous === true,
    );
    candidates.push(candidate);
    attemptedSources.set(resolved, candidate);
  }

  function discoverPluginDirectory(params: PluginDirectoryDiscoveryParams): boolean {
    const { dir, rootRealPath } = params;
    const requireBuiltRuntimeEntry =
      params.requireBuiltRuntimeEntry ??
      isManagedPluginDir({
        dir,
        realpath: rootRealPath,
        managedPluginDirs: params.managedPluginDirs,
      });
    const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
      origin: params.origin,
      rootDir: dir,
      env,
    });
    const manifest = readPackageManifest({
      dir,
      rejectHardlinks,
      rootRealPath,
      origin: params.origin,
      diagnostics,
    });
    const packageMetadata = getPackageManifestMetadata(manifest ?? undefined);
    const manifestResult = collectResourceDeclarations({
      dir,
      rootRealPath,
      origin: params.origin,
      pluginIdHint:
        normalizeOptionalString(packageMetadata?.plugin?.id) ??
        normalizeOptionalString(packageMetadata?.channel?.id) ??
        derivePackagePluginIdHint(manifest?.name),
    });
    const candidateManifest = manifestResult.ok ? manifestResult : undefined;
    const manifestId = candidateManifest?.manifest.id;
    const pluginIdHint =
      normalizeOptionalString(manifestId) ??
      normalizeOptionalString(packageMetadata?.plugin?.id) ??
      normalizeOptionalString(packageMetadata?.channel?.id) ??
      derivePackagePluginIdHint(manifest?.name) ??
      path.basename(dir);
    const packageId =
      normalizeOptionalString(manifestId) ?? normalizeOptionalString(packageMetadata?.plugin?.id);
    const extensionResolution = resolvePackageExtensionEntries(manifest ?? undefined);
    const extensions = extensionResolution.status === "ok" ? extensionResolution.entries : [];
    const markRejected = (
      diagnostic: PluginDiagnostic | undefined,
      loaded: ReadonlySet<string> = new Set(),
    ) => {
      const rejectedPlugins = resolveDeclaredPluginIds({
        packageDir: dir,
        manifest,
        manifestId: packageId,
        pluginIdHint,
        extensions,
      }).flatMap(({ idHint, ...hints }, index) =>
        loaded.has(extensions[index] ?? "")
          ? []
          : [{ id: idHint, ...hints, origin: params.origin }],
      );
      if (diagnostic && rejectedPlugins.length > 0) {
        diagnostic.rejectedPlugins = rejectedPlugins;
      }
    };
    if (
      shouldSkipIncompatiblePackagePluginApi({
        inspectingPreviousArtifact,
        origin: params.origin,
        packageManifest: packageMetadata,
        pluginId: pluginIdHint,
        packageDir: dir,
        env,
        diagnostics,
      })
    ) {
      markRejected(diagnostics.at(-1));
      return true;
    }
    if (extensionResolution.status === "invalid" || extensionResolution.status === "empty") {
      diagnostics.push({
        level: "error",
        source: dir,
        message:
          extensionResolution.status === "invalid"
            ? extensionResolution.error
            : "package.json openclaw.extensions is empty",
        ...(pluginIdHint ? { pluginId: pluginIdHint } : {}),
      });
      markRejected(diagnostics.at(-1));
      return true;
    }
    const packageEntryParams = {
      packageDir: dir,
      ...(rootRealPath !== undefined ? { packageRootRealPath: rootRealPath } : {}),
      manifest,
      pluginIdHint,
      origin: params.origin,
      requireBuiltRuntimeEntry,
      sourceLabel: dir,
      diagnostics,
      rejectHardlinks,
    };
    const setupSource = resolvePackageSetupSource(packageEntryParams);
    const addPackageCandidate = (entry: PackEntryIdHints & { source: string }) => {
      addCandidate({
        ...entry,
        effectivePluginId: extensions.length > 1 ? entry.idHint : undefined,
        diagnosticIdHint: pluginIdHint,
        ...(setupSource ? { setupSource } : {}),
        rootDir: dir,
        origin: params.origin,
        workspaceDir: params.workspaceDir,
        ...(params.installOwner ? { installOwner: params.installOwner } : {}),
        ...(params.installOwnerAmbiguous ? { installOwnerAmbiguous: true } : {}),
        manifest,
        packageDir: dir,
        requiredPluginIds: candidateManifest?.manifest.requiresPlugins,
        requiredPluginSource: candidateManifest?.manifestPath,
      });
    };

    if (extensions.length > 0) {
      const firstDiagnostic = diagnostics.length;
      const entries = resolvePluginPackageEntries({
        ...packageEntryParams,
        extensions,
        manifestId: packageId,
      });
      markRejected(diagnostics[firstDiagnostic], new Set(entries.map((entry) => entry.entryPath)));
      for (const entry of entries) {
        addPackageCandidate(entry);
      }
      return true;
    }

    const bundleFormat = detectBundleManifestFormat(dir);
    if (bundleFormat) {
      const bundleManifest = loadBundleManifest({
        rootDir: dir,
        ...(rootRealPath !== undefined ? { rootRealPath } : {}),
        bundleFormat,
        rejectHardlinks,
      });
      if (!bundleManifest.ok) {
        diagnostics.push({
          level: "error",
          message: bundleManifest.error,
          source: bundleManifest.manifestPath,
        });
        markRejected(diagnostics.at(-1));
      } else {
        addCandidate({
          idHint: bundleManifest.manifest.id,
          source: dir,
          rootDir: dir,
          origin: params.origin,
          format: "bundle",
          bundleFormat,
          workspaceDir: params.workspaceDir,
          ...(params.installOwner ? { installOwner: params.installOwner } : {}),
          ...(params.installOwnerAmbiguous ? { installOwnerAmbiguous: true } : {}),
          manifest,
          packageDir: dir,
          bundledManifestId: bundleManifest.manifest.id,
          bundledManifestPath: bundleManifest.manifestPath,
        });
        return true;
      }
    }

    let indexFile: string | undefined;
    for (const candidate of DEFAULT_PLUGIN_ENTRY_CANDIDATES) {
      const source = path.join(dir, candidate);
      try {
        if (pluginCacheStatSync(source, true)) {
          indexFile = source;
          break;
        }
      } catch (error) {
        if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
          continue;
        }
        diagnostics.push(pluginPathFailureDiagnostic(source, params.origin, error));
        // Cleanup needs the incomplete-inspection fact, while ordinary discovery
        // can still load a later implicit entry through the usual safety checks.
        continue;
      }
    }
    if (indexFile && isExtensionFile(indexFile)) {
      addPackageCandidate({ source: indexFile, idHint: manifestId ?? path.basename(dir) });
      return true;
    }
    return false;
  }

  function discoverInDirectory(
    params: Omit<PluginDirectoryDiscoveryParams, "rootRealPath"> & {
      skipRootDirKeys?: Set<string>;
      scanFiles?: boolean;
      skipDirectories?: Set<string>;
    },
  ) {
    let entries: PluginDirectoryEntry[];
    try {
      entries = readPluginCacheDirectory(params.dir).toSorted((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
    } catch (err) {
      if (
        params.origin === "config" ||
        (!hasErrnoCode(err, "ENOENT") && !hasErrnoCode(err, "ENOTDIR"))
      ) {
        diagnostics.push(pluginPathFailureDiagnostic(params.dir, params.origin, err));
      }
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(params.dir, entry.name);
      let type;
      try {
        type = entry.isSymbolicLink() ? pluginCacheStatSync(fullPath, true) : entry;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
          diagnostics.push(pluginPathFailureDiagnostic(fullPath, params.origin, error));
        }
        continue;
      }
      const entryType = type?.isFile() ? "file" : type?.isDirectory() ? "directory" : null;
      if (entryType === "file") {
        const shouldScanFile = params.scanFiles ?? params.origin === "bundled";
        if (!shouldScanFile || !isExtensionFile(fullPath)) {
          continue;
        }
        addCandidate({
          idHint: path.basename(entry.name, path.extname(entry.name)),
          source: fullPath,
          rootDir: path.dirname(fullPath),
          origin: params.origin,
          workspaceDir: params.workspaceDir,
          ...(params.installOwner ? { installOwner: params.installOwner } : {}),
          ...(params.installOwnerAmbiguous ? { installOwnerAmbiguous: true } : {}),
        });
        continue;
      }
      if (entryType !== "directory") {
        continue;
      }
      if (params.skipDirectories?.has(entry.name)) {
        continue;
      }
      if (shouldIgnoreScannedDirectory(entry.name)) {
        continue;
      }

      const fullPathRealPath = pluginCacheRealpathSync(fullPath) ?? undefined;
      const fullPathDirKey = fullPathRealPath ?? path.resolve(fullPath);
      if (
        params.origin === "bundled" &&
        !isPathInside(
          pluginCacheRealpathSync(params.dir) ?? path.resolve(params.dir),
          fullPathDirKey,
        )
      ) {
        diagnostics.push({
          level: "error",
          source: fullPath,
          message: `blocked plugin candidate: package directory escapes bundled root (${fullPath})`,
        });
        continue;
      }
      if (params.skipRootDirKeys?.has(fullPathDirKey)) {
        continue;
      }
      discoverPluginDirectory({
        ...params,
        dir: fullPath,
        rootRealPath: fullPathRealPath,
      });
    }
  }

  function discoverFromPath(
    params: Omit<Parameters<typeof discoverInDirectory>[0], "dir" | "skipDirectories"> & {
      rawPath: string;
    },
  ) {
    const resolved = resolveUserPath(params.rawPath, env);
    const firstDiagnostic = diagnostics.length;
    const stat = inspectPluginLoadPath(resolved, params.origin, diagnostics);
    const missing = diagnostics
      .slice(firstDiagnostic)
      .some((diagnostic) => diagnostic.code === "configured-plugin-path-unavailable");
    if ((stat?.isFile() || missing) && isExtensionFile(resolved)) {
      const dir = path.dirname(resolved);
      const origin =
        (params.origin === "config" || params.origin === "global") &&
        isHostBundledPluginRoot(dir, env)
          ? "bundled"
          : params.origin;
      collectResourceDeclarations({
        dir,
        rootRealPath: pluginCacheRealpathSync(dir) ?? undefined,
        origin,
      });
    }
    if (!stat) {
      return;
    }
    const origin =
      (params.origin === "config" || params.origin === "global") &&
      isHostBundledPluginRoot(stat.isFile() ? path.dirname(resolved) : resolved, env)
        ? "bundled"
        : params.origin;
    if (stat.isFile()) {
      if (!isExtensionFile(resolved)) {
        diagnostics.push({
          level: "error",
          message: `plugin path is not a supported file: ${resolved}`,
          source: resolved,
        });
        return;
      }
      addCandidate({
        idHint: path.basename(resolved, path.extname(resolved)),
        source: resolved,
        rootDir: path.dirname(resolved),
        origin,
        workspaceDir: params.workspaceDir,
        ...(params.installOwner ? { installOwner: params.installOwner } : {}),
        ...(params.installOwnerAmbiguous ? { installOwnerAmbiguous: true } : {}),
      });
      return;
    }

    if (stat.isDirectory()) {
      if (
        discoverPluginDirectory({
          ...params,
          origin,
          dir: resolved,
          rootRealPath: pluginCacheRealpathSync(resolved) ?? undefined,
        })
      ) {
        return;
      }

      discoverInDirectory({
        dir: resolved,
        origin,
        workspaceDir: params.workspaceDir,
        ...(params.scanFiles !== undefined || params.origin === "config"
          ? { scanFiles: params.scanFiles ?? true }
          : {}),
        ...(params.requireBuiltRuntimeEntry !== undefined
          ? { requireBuiltRuntimeEntry: params.requireBuiltRuntimeEntry }
          : {}),
        ...(params.managedPluginDirs ? { managedPluginDirs: params.managedPluginDirs } : {}),
        ...(params.skipRootDirKeys ? { skipRootDirKeys: params.skipRootDirKeys } : {}),
      });
    }
  }

  function discoverConfiguredPaths(loadPaths: readonly string[], workspaceDir?: string): void {
    const firstConfigured = candidates.length;
    for (const loadPath of loadPaths) {
      if (typeof loadPath === "string" && loadPath.trim()) {
        discoverFromPath({ rawPath: loadPath.trim(), origin: "config", workspaceDir });
      }
    }
    for (const candidate of candidates.slice(firstConfigured)) {
      candidate.configSelected = true;
    }
  }
  function finish(): PluginDiscoveryResult {
    const candidatesBySource = new Map<string, PluginCandidate>();
    const seenDiagnostics = new Set<string>();
    const uniqueDiagnostics: PluginDiagnostic[] = [];
    for (const candidate of candidates) {
      const key = pluginCacheRealpathSync(candidate.source) ?? path.resolve(candidate.source);
      const existing = candidatesBySource.get(key);
      if (existing) {
        const retained = candidate.origin === "bundled" ? candidate : existing;
        const duplicate = retained === candidate ? existing : candidate;
        if (duplicate.origin === "config" || duplicate.configSelected) {
          retained.configSelected = true;
        }
        if (duplicate.sourcePreferred) {
          retained.sourcePreferred = true;
        }
        mergeCandidateInstallOwner(
          retained,
          resolvePluginCandidateInstallOwner(duplicate),
          isPluginCandidateInstallOwnerAmbiguous(duplicate),
        );
        candidatesBySource.set(key, retained);
        continue;
      }
      candidatesBySource.set(key, candidate);
    }
    for (const diagnostic of diagnostics) {
      const key = [
        diagnostic.level,
        diagnostic.pluginId ?? "",
        diagnostic.source ?? "",
        diagnostic.message,
      ].join("\0");
      if (seenDiagnostics.has(key)) {
        continue;
      }
      seenDiagnostics.add(key);
      uniqueDiagnostics.push(diagnostic);
    }

    result.candidates = [...candidatesBySource.values()];
    result.diagnostics = uniqueDiagnostics;
    return result;
  }
  return {
    result,
    discoverConfiguredPaths,
    discoverFromPath,
    discoverInDirectory,
    finish,
  };
}

function discoveryPolicy(env: NodeJS.ProcessEnv, bundledRoot?: string) {
  return {
    ownershipUid: currentUid(),
    compatibilityHostVersion: resolveCompatibilityHostVersion(env),
    bundledRoot: bundledRoot ?? resolveBundledPluginsDir(env) ?? "",
    nix: resolveIsNixMode(env),
    sourceOverlaysDisabled: env.OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS ?? "",
    home: env.OPENCLAW_HOME ?? "",
    userHome: env.HOME ?? "",
    userProfile: env.USERPROFILE ?? "",
    cwd: process.cwd(),
  };
}

export function discoverConfiguredPluginLoadPaths(
  params: ConfiguredPluginDiscoveryParams,
): PluginDiscoveryResult {
  const env = params.env ?? process.env;
  const cache = getPluginCache().metadata.discovery;
  const key = hashStableJson({
    phase: params.deduplicate ? "configured-published" : "configured-raw",
    inspectingPreviousArtifact: params.inspectingPreviousArtifact === true,
    loadPaths: params.loadPaths,
    workspaceDir: params.workspaceDir,
    policy: discoveryPolicy(env),
  });
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const scanner = createPluginScanner(env, params.inspectingPreviousArtifact);
  scanner.discoverConfiguredPaths(params.loadPaths, normalizeOptionalString(params.workspaceDir));
  const result = params.deduplicate ? scanner.finish() : scanner.result;
  cache.set(key, result);
  return result;
}

function discoverSharedPluginRoots(params: {
  roots: Pick<PluginSourceRoots, "stock" | "global">;
  installRecords?: Record<string, PluginInstallRecord>;
  env: NodeJS.ProcessEnv;
  rootScope?: PluginDiscoveryRootScope;
}) {
  const { roots, env } = params;
  const cache = getPluginCache().metadata.sharedDiscovery;
  const key = hashStableJson({
    roots,
    installRecords: Object.entries(params.installRecords ?? {}),
    rootScope: params.rootScope ?? "all",
    policy: discoveryPolicy(env, roots.stock),
  });
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const scanner = createPluginScanner(env);
  const { result, discoverInDirectory } = scanner;
  const workspaceCandidates = new Set<PluginCandidate>();
  const discoverWorkspacePath = (options: Parameters<typeof scanner.discoverFromPath>[0]) => {
    const first = result.candidates.length;
    scanner.discoverFromPath(options);
    for (const candidate of result.candidates.slice(first)) {
      workspaceCandidates.add(candidate);
    }
  };
  tracePluginLifecyclePhase(
    "discovery scan",
    () => {
      for (const sourceOverlayDir of listBundledSourceOverlayDirs({
        bundledRoot: roots.stock,
        env,
      })) {
        const firstOverlay = result.candidates.length;
        discoverWorkspacePath({ rawPath: sourceOverlayDir, origin: "bundled" });
        for (const candidate of result.candidates.slice(firstOverlay)) {
          candidate.sourcePreferred = true;
        }
        result.diagnostics.push({
          level: "warn",
          source: sourceOverlayDir,
          message:
            "using bind-mounted bundled plugin source overlay; this source overrides the packaged dist bundle for the same plugin id",
        });
      }
      const sourceCheckoutDependencyDiagnostic = resolveSourceCheckoutDependencyDiagnostic(env);
      if (sourceCheckoutDependencyDiagnostic) {
        result.diagnostics.push({
          level: "warn",
          source: sourceCheckoutDependencyDiagnostic.source,
          message: sourceCheckoutDependencyDiagnostic.message,
        });
      }
      const sourceCheckoutExtensionsDir = resolveBundledSourceCheckoutExtensionsDir(roots.stock);
      const bundledDistOptOutDirectories = readBundledDistOptOutDirectoryNames(
        sourceCheckoutExtensionsDir,
        result.diagnostics,
      );
      if (sourceCheckoutExtensionsDir) {
        for (const dirName of bundledDistOptOutDirectories) {
          discoverWorkspacePath({
            rawPath: path.join(sourceCheckoutExtensionsDir, dirName),
            origin: "bundled",
          });
        }
      }
      if (roots.stock) {
        discoverInDirectory({
          dir: roots.stock,
          origin: "bundled",
          skipDirectories: bundledDistOptOutDirectories,
        });
      }
      const sourceCheckoutMatchesBundledRoot = resolvesToSameDirectory(
        sourceCheckoutExtensionsDir,
        roots.stock,
      );
      if (sourceCheckoutExtensionsDir && !sourceCheckoutMatchesBundledRoot) {
        discoverInDirectory({
          dir: sourceCheckoutExtensionsDir,
          origin: "bundled",
          skipDirectories: readChildDirectoryNames(roots.stock, result.diagnostics),
        });
      }
      if (params.rootScope !== "bundled") {
        const { installedPaths, installedPluginDirKeys, managedPluginDirs } =
          prepareInstalledPluginPaths(params.installRecords, env, result.diagnostics);
        for (const installedPath of installedPaths) {
          discoverWorkspacePath({
            rawPath: installedPath.path,
            origin: "global",
            ...(installedPath.installOwner ? { installOwner: installedPath.installOwner } : {}),
            ...(installedPath.installOwnerAmbiguous ? { installOwnerAmbiguous: true } : {}),
            requireBuiltRuntimeEntry: installedPath.requireBuiltRuntimeEntry,
            managedPluginDirs,
            scanFiles: true,
          });
        }
        discoverInDirectory({
          dir: roots.global,
          origin: "global",
          managedPluginDirs,
          skipRootDirKeys: installedPluginDirKeys,
        });
      }
    },
    { scope: "shared" },
  );
  const shared = {
    candidates: result.candidates.map((candidate) => ({
      candidate,
      usesWorkspace: workspaceCandidates.has(candidate),
    })),
    diagnostics: result.diagnostics,
    resourceDeclarations: result.resourceDeclarations,
  };
  cache.set(key, shared);
  return shared;
}

export function discoverOpenClawPlugins(params: {
  workspaceDir?: string;
  extraPaths?: string[];
  installRecords?: Record<string, PluginInstallRecord>;
  env?: NodeJS.ProcessEnv;
  rootScope?: PluginDiscoveryRootScope;
  bundledRoot?: string;
}): PluginDiscoveryResult {
  const env = params.env ?? process.env;
  const workspaceDir = normalizeOptionalString(params.workspaceDir);
  const workspaceRoot = workspaceDir ? resolveUserPath(workspaceDir, env) : undefined;
  const defaultRoots = resolvePluginSourceRoots({ workspaceDir: workspaceRoot, env });
  const roots = params.bundledRoot
    ? { ...defaultRoots, stock: path.resolve(params.bundledRoot) }
    : defaultRoots;
  const cache = getPluginCache().metadata.discovery;
  const key = hashStableJson({
    phase: "all",
    roots,
    workspaceDir,
    loadPaths: params.extraPaths ?? [],
    installRecords: Object.entries(params.installRecords ?? {}),
    rootScope: params.rootScope ?? "all",
    policy: discoveryPolicy(env, roots.stock),
  });
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const scanner = createPluginScanner(env);
  const { result, discoverInDirectory } = scanner;
  if (params.rootScope !== "bundled") {
    tracePluginLifecyclePhase(
      "discovery scan",
      () => {
        scanner.discoverConfiguredPaths(params.extraPaths ?? [], workspaceDir);
        const workspaceMatchesSharedRoot =
          resolvesToSameDirectory(workspaceRoot, roots.stock) ||
          resolvesToSameDirectory(roots.workspace, roots.global);
        if (roots.workspace && workspaceRoot && !workspaceMatchesSharedRoot) {
          discoverInDirectory({
            dir: roots.workspace,
            origin: "workspace",
            workspaceDir: workspaceRoot,
          });
        }
      },
      { scope: "scoped", extraPathCount: params.extraPaths?.length ?? 0 },
    );
  }
  const shared = discoverSharedPluginRoots({
    roots: { stock: roots.stock, global: roots.global },
    installRecords: params.installRecords,
    env,
    rootScope: params.rootScope,
  });
  for (const { candidate, usesWorkspace } of shared.candidates) {
    result.candidates.push({ ...candidate, ...(usesWorkspace ? { workspaceDir } : {}) });
  }
  result.diagnostics.push(...shared.diagnostics);
  if (shared.resourceDeclarations?.length) {
    (result.resourceDeclarations ??= []).push(...shared.resourceDeclarations);
  }
  scanner.finish();
  addMissingRequiredPluginDiagnostics(result, { env });
  cache.set(key, result);
  return result;
}
