import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { readGatewayDispatchConfig } from "../config/gateway-dispatch-config.js";
import { resolveConfigPath } from "../config/paths.js";
import {
  getConfigResolutionFacts,
  hasUnresolvedConfigPathInSubtree,
} from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { tryReadJsonSync } from "../infra/json-files.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";
import { buildLegacyBundledRootPath } from "./bundled-load-path-aliases.js";
import { listBundledSourceOverlayDirs } from "./bundled-source-overlays.js";
import { normalizePluginsConfig } from "./config-state.js";
import {
  appendPluginControlPlaneWorkspaceDiagnostic,
  resolvePluginControlPlaneWorkspace,
} from "./control-plane-workspace.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import {
  isBundledPluginInsideDevSourceRoot,
  resolveOpenClawDevSourceRoot,
} from "./dev-source-root.js";
import { isConfiguredPluginPathDiagnosticCode } from "./discovery-availability.js";
import { discoverConfiguredPluginLoadPaths, type PluginDiscoveryResult } from "./discovery.js";
import { resolvePluginDoctorContractArtifact } from "./doctor-contract-artifact.js";
import { safeFileSignature, safeHashFile } from "./installed-plugin-index-hash.js";
import { hasOptionalMissingPluginManifestFile } from "./installed-plugin-index-manifest.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import { preservePluginSourceAdmissions } from "./installed-plugin-index-source-admissions.js";
import {
  readPersistedInstalledPluginIndexSync,
  type InstalledPluginIndexStoreOptions,
} from "./installed-plugin-index-store.js";
import {
  diffInstalledPluginIndexInvalidationReasons,
  extractPluginInstallRecordsFromInstalledPluginIndex,
  hasInstalledPluginIndexWorkspaceScopeMismatch,
  hasMissingConfigPathActivationMetadata,
  loadInstalledPluginIndexWithDiscovery,
  projectInstalledPluginIndexPolicy,
  resolveInstalledPluginIndexPolicyHash,
  type InstalledPluginIndex,
  type InstalledPluginIndexRecord,
  type LoadInstalledPluginIndexParams,
} from "./installed-plugin-index.js";
import { hasMissingInstalledPluginOwnerMetadata } from "./installed-plugin-package-ownership.js";
import { prepareInstalledPluginCandidateResolver } from "./manifest-registry-installed.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "./manifest-registry.js";
import { getPackageManifestMetadata, type PackageManifest } from "./manifest.js";
import { isPathInside, safeRealpathSync } from "./path-safety.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import {
  diffPluginRegistryRecords,
  isContainedPluginPath,
  resolvePluginRegistryContent,
} from "./plugin-registry-comparison.js";
import type {
  PluginRegistrySnapshotDiagnostic,
  PluginRegistrySnapshotSource,
} from "./plugin-registry-snapshot.types.js";
import { resolvePluginSourceRoots } from "./roots.js";

export type PluginRegistrySnapshot = InstalledPluginIndex;
export type PluginRegistryRecord = InstalledPluginIndexRecord;
export type {
  PluginRegistrySnapshotDiagnostic,
  PluginRegistrySnapshotSource,
} from "./plugin-registry-snapshot.types.js";

type PluginRegistrySnapshotResult = {
  snapshot: PluginRegistrySnapshot;
  source: PluginRegistrySnapshotSource;
  diagnostics: readonly PluginRegistrySnapshotDiagnostic[];
  discovery?: PluginDiscoveryResult;
  manifestRegistry?: PluginManifestRegistry;
};

export type LoadPluginRegistryParams = LoadInstalledPluginIndexParams &
  InstalledPluginIndexStoreOptions & {
    index?: PluginRegistrySnapshot;
    preferPersisted?: boolean;
    allowCurrent?: boolean;
  };

export function resolveControlPlaneRegistryParams<T extends LoadInstalledPluginIndexParams>(
  params: T,
): T {
  if (!params.config) {
    return params;
  }
  const workspace = resolvePluginControlPlaneWorkspace({
    config: params.config,
    env: params.env,
    workspaceDir: params.workspaceDir,
  });
  const diagnostics = appendPluginControlPlaneWorkspaceDiagnostic(
    params.diagnostics ?? [],
    workspace,
  );
  return {
    ...params,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(workspace.workspaceDir !== undefined ? { workspaceDir: workspace.workspaceDir } : {}),
  };
}

export function canReusePluginRegistrySnapshot(params: LoadPluginRegistryParams): boolean {
  return (
    params.index === undefined &&
    params.allowCurrent !== false &&
    params.preferPersisted !== false &&
    params.stateDir === undefined &&
    params.filePath === undefined &&
    params.pluginIndexFilePath === undefined &&
    params.installRecords === undefined &&
    params.candidates === undefined &&
    params.diagnostics === undefined &&
    params.discovery === undefined &&
    params.now === undefined
  );
}

export function getCurrentPluginMetadataSnapshotForRegistry(params: LoadPluginRegistryParams) {
  if (!canReusePluginRegistrySnapshot(params)) {
    return undefined;
  }
  return getCurrentPluginMetadataSnapshot({
    config: params.config,
    env: params.env ?? process.env,
    ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
  });
}

function loadCurrentPluginRegistrySnapshotResult(
  params: LoadPluginRegistryParams,
): PluginRegistrySnapshotResult | undefined {
  const current = getCurrentPluginMetadataSnapshotForRegistry(params);
  if (!current) {
    return undefined;
  }
  return {
    snapshot: current.index,
    source:
      current.registrySource ?? (current.registryDiagnostics.length > 0 ? "derived" : "provided"),
    diagnostics: current.registryDiagnostics,
    ...(current.discovery ? { discovery: current.discovery } : {}),
    manifestRegistry: current.manifestRegistry,
  };
}

function fileContentMatches(
  filePath: string,
  hash: string,
  signature?: InstalledPluginIndexRecord["manifestFile"],
  trustSignature = true,
): boolean {
  const current = safeFileSignature(filePath);
  if (!current) {
    return false;
  }
  if (
    trustSignature &&
    signature?.ctimeMs !== undefined &&
    current.size === signature.size &&
    current.mtimeMs === signature.mtimeMs &&
    current.ctimeMs === signature.ctimeMs
  ) {
    return true;
  }
  return safeHashFile(filePath) === hash;
}

function hasStaleDoctorContractFiles(
  index: InstalledPluginIndex,
  params: Pick<LoadPluginRegistryParams, "config" | "env">,
): boolean {
  const resolveCandidate = prepareInstalledPluginCandidateResolver({
    config: params.config,
    env: params.env,
  });
  return index.plugins.some((plugin) => {
    if (!plugin.enabled && !fs.existsSync(plugin.rootDir)) {
      return false;
    }
    const artifact = resolvePluginDoctorContractArtifact(resolveCandidate(plugin));
    return artifact
      ? !plugin.doctorContractHash ||
          !fileContentMatches(
            artifact.modulePath,
            plugin.doctorContractHash,
            plugin.doctorContractFile,
          )
      : plugin.doctorContractHash !== undefined || plugin.doctorContractFile !== undefined;
  });
}

function hasStalePersistedPluginMetadataFiles(index: InstalledPluginIndex): boolean {
  const realpathCache = new Map<string, string>();
  return index.plugins.some((plugin) => {
    if (!isContainedPluginPath(plugin.rootDir, plugin.rootDir, realpathCache)) {
      return true;
    }
    const rootExists = fs.existsSync(plugin.rootDir);
    if (!rootExists && plugin.enabled) {
      return true;
    }
    for (const artifactPath of [plugin.source, plugin.setupSource, plugin.manifestPath]) {
      if (artifactPath && !isContainedPluginPath(plugin.rootDir, artifactPath, realpathCache)) {
        return true;
      }
    }
    if (
      plugin.enabled &&
      ((plugin.source ? !fs.existsSync(plugin.source) : false) ||
        (plugin.setupSource ? !fs.existsSync(plugin.setupSource) : false))
    ) {
      return true;
    }
    if (!hasOptionalMissingPluginManifestFile(plugin)) {
      if (!fs.existsSync(plugin.manifestPath)) {
        if (plugin.enabled) {
          return true;
        }
      } else if (
        !fileContentMatches(plugin.manifestPath, plugin.manifestHash, plugin.manifestFile)
      ) {
        return true;
      }
    }
    if (!plugin.packageJson) {
      return false;
    }
    const packageJsonPath = path.resolve(plugin.rootDir, plugin.packageJson.path);
    if (!isContainedPluginPath(plugin.rootDir, packageJsonPath, realpathCache)) {
      return true;
    }
    if (!fs.existsSync(packageJsonPath)) {
      return plugin.enabled;
    }
    return !fileContentMatches(
      packageJsonPath,
      plugin.packageJson.hash,
      plugin.packageJson.fileSignature,
      plugin.origin === "bundled",
    );
  });
}

function isRealPathInside(
  parentPath: string,
  childPath: string,
  cache: Map<string, string>,
): boolean {
  const parent = safeRealpathSync(parentPath, cache);
  const child = safeRealpathSync(childPath, cache);
  return Boolean(parent && child && isPathInside(parent, child));
}

function hasMismatchedPersistedBundledRoot(
  index: InstalledPluginIndex,
  env: NodeJS.ProcessEnv,
): boolean {
  const bundledRoot = resolveBundledPluginsDir(env);
  if (!bundledRoot) {
    return false;
  }
  const realpathCache = new Map<string, string>();
  const overlays = listBundledSourceOverlayDirs({ bundledRoot, env });
  const legacyRoot = buildLegacyBundledRootPath(bundledRoot);
  const sourceCheckout =
    legacyRoot &&
    fs.existsSync(path.join(path.dirname(legacyRoot), ".git")) &&
    fs.existsSync(path.join(path.dirname(legacyRoot), "pnpm-workspace.yaml")) &&
    fs.existsSync(path.join(path.dirname(legacyRoot), "src"));
  return index.plugins.some((plugin) => {
    if (plugin.origin !== "bundled") {
      return false;
    }
    if (!plugin.enabled && !fs.existsSync(plugin.rootDir)) {
      const allowedRoots = [bundledRoot, ...overlays, ...(legacyRoot ? [legacyRoot] : [])];
      return !allowedRoots.some((root) =>
        isContainedPluginPath(root, plugin.rootDir, realpathCache),
      );
    }
    if (isRealPathInside(bundledRoot, plugin.rootDir, realpathCache)) {
      const sourcePluginRoot =
        legacyRoot &&
        path.join(
          legacyRoot,
          path.relative(
            safeRealpathSync(bundledRoot, realpathCache) ?? bundledRoot,
            safeRealpathSync(plugin.rootDir, realpathCache) ?? plugin.rootDir,
          ),
        );
      return Boolean(
        sourcePluginRoot &&
        (overlays.some((root) => isRealPathInside(root, sourcePluginRoot, realpathCache)) ||
          (sourceCheckout &&
            getPackageManifestMetadata(
              tryReadJsonSync<PackageManifest>(path.join(sourcePluginRoot, "package.json")) ??
                undefined,
            )?.build?.bundledDist === false)),
      );
    }
    return (
      !overlays.some((root) => isRealPathInside(root, plugin.rootDir, realpathCache)) &&
      !(
        plugin.packageBuild?.bundledDist === false &&
        legacyRoot &&
        isRealPathInside(legacyRoot, plugin.rootDir, realpathCache)
      )
    );
  });
}

function hasRecoveredInstallRecordsMissingFromPersistedIndex(
  index: InstalledPluginIndex,
  params: LoadPluginRegistryParams,
  env: NodeJS.ProcessEnv,
): boolean {
  const installRecords = loadInstalledPluginIndexInstallRecordsSync({
    env,
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
    ...(params.filePath
      ? { filePath: params.filePath }
      : params.pluginIndexFilePath
        ? { filePath: params.pluginIndexFilePath }
        : {}),
  });
  return Object.keys(installRecords).some((pluginId) => !index.installRecords?.[pluginId]);
}

function readPluginsConfig(params: LoadPluginRegistryParams): OpenClawConfig["plugins"] {
  const env = cloneEnvWithPlatformSemantics(params.env ?? process.env);
  try {
    const configPath = resolveConfigPath(env, params.stateDir);
    const config = readGatewayDispatchConfig({ configPath, env });
    const { plugins = {} } = config;
    const { load = {} } = plugins;
    const { paths = [] } = load;
    const hasConfigObject = getConfigResolutionFacts(config) !== null;
    const hasValidPaths = isRecord(plugins) && isRecord(load) && isStringArray(paths);
    return hasConfigObject &&
      hasValidPaths &&
      !hasUnresolvedConfigPathInSubtree(config, "plugins.load.paths")
      ? plugins
      : undefined;
  } catch {
    return undefined;
  }
}

function readConfigAfterRemovedLoadPath(
  index: InstalledPluginIndex,
  params: LoadPluginRegistryParams,
): OpenClawConfig | undefined {
  const saved = index.plugins.filter((plugin) => plugin.enabled && plugin.origin === "config");
  const plugins = saved.length > 0 ? readPluginsConfig(params) : undefined;
  if (!plugins) {
    return undefined;
  }
  const { candidates } = discoverConfiguredPluginLoadPaths({
    loadPaths: normalizePluginsConfig(plugins).loadPaths,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const listed = new Set(candidates.map(({ source }) => source));
  const config = params.config ?? { plugins };
  return saved.every((plugin) => listed.has(plugin.source ?? plugin.rootDir))
    ? undefined
    : { ...config, plugins: { ...config.plugins, load: plugins.load } };
}

function retainSavedPolicy(
  index: InstalledPluginIndex,
  saved: InstalledPluginIndex,
): InstalledPluginIndex {
  const savedPlugins = new Map(saved.plugins.map((plugin) => [plugin.pluginId, plugin]));
  return {
    ...index,
    policyHash: saved.policyHash,
    plugins: index.plugins.map((plugin) => {
      const previous = savedPlugins.get(plugin.pluginId);
      const hasSamePolicy = previous?.origin === plugin.origin;
      return {
        ...plugin,
        enabled: previous?.enabled === true && (hasSamePolicy || plugin.enabled),
      };
    }),
  };
}

function requiresDerivedRegistryValidation(
  index: InstalledPluginIndex,
  params: LoadPluginRegistryParams,
  env: NodeJS.ProcessEnv,
  hasStalePluginFiles: () => boolean,
  hasMismatchedBundledRoot: () => boolean,
): boolean {
  const bundledRoot = resolveBundledPluginsDir(env);
  return (
    hasStalePluginFiles() ||
    hasInstalledPluginIndexWorkspaceScopeMismatch(index, params.workspaceDir) ||
    params.candidates !== undefined ||
    params.discovery !== undefined ||
    params.diagnostics !== undefined ||
    params.installRecords !== undefined ||
    resolveOpenClawDevSourceRoot(env) !== null ||
    (bundledRoot !== undefined &&
      isBundledPluginInsideDevSourceRoot({ rootDir: bundledRoot, env })) ||
    normalizePluginsConfig(params.config?.plugins).loadPaths.length > 0 ||
    hasMissingConfigPathActivationMetadata(index) ||
    hasMissingInstalledPluginOwnerMetadata(index, env) ||
    index.diagnostics.some(
      ({ code, pluginId, source }) =>
        (params.config !== undefined && isConfiguredPluginPathDiagnosticCode(code)) ||
        Boolean(pluginId && source && path.isAbsolute(source) && !fs.existsSync(source)),
    ) ||
    hasMismatchedBundledRoot() ||
    hasRecoveredInstallRecordsMissingFromPersistedIndex(index, params, env) ||
    hasConfiguredGlobalSourcePluginMissingFromPersistedIndex(params, index, env)
  );
}

function hasConfiguredGlobalSourcePluginMissingFromPersistedIndex(
  params: LoadPluginRegistryParams,
  index: InstalledPluginIndex,
  env: NodeJS.ProcessEnv,
): boolean {
  const plugins = normalizePluginsConfig(params.config?.plugins);
  const persistedPluginIds = new Set(index.plugins.map((plugin) => plugin.pluginId));
  const missingConfiguredPluginIds = new Set(
    [
      ...Object.keys(plugins.entries),
      ...plugins.allow,
      ...Object.values(plugins.slots).filter((pluginId): pluginId is string => pluginId != null),
    ].filter((pluginId) => !persistedPluginIds.has(pluginId)),
  );
  if (missingConfiguredPluginIds.size === 0) {
    return false;
  }
  const globalExtensionsRoot = resolvePluginSourceRoots({
    workspaceDir: params.workspaceDir,
    env,
  }).global;
  const discovery = discoverConfiguredPluginLoadPaths({
    loadPaths: [globalExtensionsRoot],
    workspaceDir: params.workspaceDir,
    env,
  });
  const registry = loadPluginManifestRegistryCore({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
    candidates: discovery.candidates,
    diagnostics: discovery.diagnostics,
    installRecords: extractPluginInstallRecordsFromInstalledPluginIndex(index),
  });
  return registry.plugins.some((plugin) => missingConfiguredPluginIds.has(plugin.id));
}

export function loadPluginRegistrySnapshotWithMetadata(
  params: LoadPluginRegistryParams = {},
): PluginRegistrySnapshotResult {
  return preparePluginRegistrySnapshotReader(params)(params.workspaceDir);
}

export function preparePluginRegistrySnapshotReader(params: LoadPluginRegistryParams = {}) {
  let prepared: ReturnType<typeof preparePersistedRegistryValidation> | undefined;
  return (workspaceDir: string | undefined): PluginRegistrySnapshotResult =>
    loadPluginRegistrySnapshotWithPreparedValidation(
      { ...params, workspaceDir },
      () => (prepared ??= preparePersistedRegistryValidation(params)),
    );
}

function preparePersistedRegistryValidation(params: LoadPluginRegistryParams) {
  const env = params.env ?? process.env;
  const persistedIndex = readPersistedInstalledPluginIndexSync(params);
  let stalePluginFiles: boolean | undefined;
  let mismatchedBundledRoot: boolean | undefined;
  return {
    persistedIndex,
    hasStalePluginFiles: () =>
      (stalePluginFiles ??= persistedIndex
        ? hasStalePersistedPluginMetadataFiles(persistedIndex) ||
          hasStaleDoctorContractFiles(persistedIndex, params)
        : false),
    hasMismatchedBundledRoot: () =>
      (mismatchedBundledRoot ??= persistedIndex
        ? hasMismatchedPersistedBundledRoot(persistedIndex, env)
        : false),
  };
}

function loadPluginRegistrySnapshotWithPreparedValidation(
  params: LoadPluginRegistryParams,
  readPrepared: () => ReturnType<typeof preparePersistedRegistryValidation>,
): PluginRegistrySnapshotResult {
  if (params.index) {
    return {
      snapshot: params.index,
      source: "provided",
      diagnostics: [],
    };
  }
  const current = loadCurrentPluginRegistrySnapshotResult(params);
  if (current) {
    return current;
  }

  const env = params.env ?? process.env;
  const persistedReadsEnabled = params.preferPersisted !== false;
  if (!persistedReadsEnabled) {
    const derived = loadInstalledPluginIndexWithDiscovery({
      ...params,
      installRecords: params.installRecords ?? {},
    });
    return {
      snapshot: derived.index,
      source: "derived",
      diagnostics: [],
      discovery: derived.discovery,
      manifestRegistry: derived.manifestRegistry,
    };
  }

  const diagnostics: PluginRegistrySnapshotDiagnostic[] = [];
  const { persistedIndex, hasStalePluginFiles, hasMismatchedBundledRoot } = readPrepared();
  let currentConfig: OpenClawConfig | undefined;
  if (!persistedIndex) {
    diagnostics.push({
      level: "info",
      code: "persisted-registry-missing",
      message: "Persisted plugin registry is missing or invalid; using derived plugin index.",
    });
  } else {
    const policyHash = params.config
      ? resolveInstalledPluginIndexPolicyHash(params.config, params.env, {
          artifactPreservingReadOnly: params.artifactPreservingReadOnly,
        })
      : persistedIndex.policyHash;
    if (policyHash !== persistedIndex.policyHash) {
      diagnostics.push({
        level: "warn",
        code: "persisted-registry-stale-policy",
        message:
          "Persisted plugin registry policy does not match current config; projecting current policy over the persisted inventory. Run `openclaw plugins registry --refresh` to update the persisted registry.",
      });
    }
    if (
      !requiresDerivedRegistryValidation(
        persistedIndex,
        params,
        env,
        hasStalePluginFiles,
        hasMismatchedBundledRoot,
      )
    ) {
      if (policyHash === persistedIndex.policyHash) {
        currentConfig = readConfigAfterRemovedLoadPath(persistedIndex, params);
        if (!currentConfig) {
          return { snapshot: persistedIndex, source: "persisted", diagnostics };
        }
      }
      const projected: InstalledPluginIndex = {
        ...persistedIndex,
        policyHash,
        plugins: projectInstalledPluginIndexPolicy({
          plugins: persistedIndex.plugins,
          config: params.config,
          env,
          artifactPreservingReadOnly: params.artifactPreservingReadOnly,
        }),
      };
      const activated: InstalledPluginIndex = {
        ...projected,
        plugins: projected.plugins.filter(
          (plugin, index) => plugin.enabled && !persistedIndex.plugins[index]?.enabled,
        ),
      };
      currentConfig ??= readConfigAfterRemovedLoadPath(projected, params);
      if (
        !currentConfig &&
        (activated.plugins.length === 0 ||
          !(
            hasStalePersistedPluginMetadataFiles(activated) ||
            hasStaleDoctorContractFiles(activated, params) ||
            hasMismatchedPersistedBundledRoot(activated, env)
          ))
      ) {
        return { snapshot: projected, source: "derived", diagnostics };
      }
    }
  }

  const derived = loadInstalledPluginIndexWithDiscovery({
    ...params,
    ...(currentConfig ? { config: currentConfig } : {}),
    ...(params.filePath && !params.pluginIndexFilePath
      ? { pluginIndexFilePath: params.filePath }
      : {}),
  });
  if (persistedIndex && currentConfig && !params.config) {
    derived.index = retainSavedPolicy(derived.index, persistedIndex);
  }
  const comparePackageJsonPath =
    params.candidates !== undefined || params.discovery !== undefined || hasStalePluginFiles();
  const excludedMissingDisabledPlugins = new Map<string, string>();
  if (
    persistedIndex &&
    params.candidates === undefined &&
    params.discovery === undefined &&
    params.installRecords === undefined &&
    !hasStalePluginFiles() &&
    !hasMismatchedBundledRoot()
  ) {
    const derivedPluginIds = new Set(derived.index.plugins.map((plugin) => plugin.pluginId));
    for (const plugin of persistedIndex.plugins) {
      if (!plugin.enabled && !derivedPluginIds.has(plugin.pluginId)) {
        excludedMissingDisabledPlugins.set(plugin.pluginId, plugin.rootDir);
      }
    }
  }
  const contentMatches =
    persistedIndex &&
    diagnostics.length === 0 &&
    isDeepStrictEqual(
      resolvePluginRegistryContent(
        persistedIndex,
        comparePackageJsonPath,
        excludedMissingDisabledPlugins,
      ),
      resolvePluginRegistryContent(
        derived.index,
        comparePackageJsonPath,
        excludedMissingDisabledPlugins,
      ),
    );
  if (persistedIndex && contentMatches) {
    const packageMetadataMatches =
      comparePackageJsonPath ||
      isDeepStrictEqual(
        resolvePluginRegistryContent(persistedIndex, true),
        resolvePluginRegistryContent(derived.index, true),
      );
    return {
      snapshot: persistedIndex,
      source: "persisted",
      diagnostics,
      discovery: derived.discovery,
      ...(packageMetadataMatches ? { manifestRegistry: derived.manifestRegistry } : {}),
    };
  } else if (persistedIndex && diagnostics.length === 0) {
    const differences = diffPluginRegistryRecords(
      persistedIndex,
      derived.index,
      comparePackageJsonPath,
      excludedMissingDisabledPlugins,
    );
    diagnostics.push({
      level: "warn",
      code: "persisted-registry-stale-source",
      message:
        "Persisted plugin registry no longer matches current plugin discovery or metadata; using derived plugin index. Run `openclaw plugins registry --refresh` to update the persisted registry.",
      ...(differences.length > 0 ? { differences } : {}),
    });
  }

  const snapshot = persistedIndex?.plugins.some((plugin) => plugin.sourceAdmissions)
    ? { ...derived.index, plugins: derived.index.plugins.map((plugin) => ({ ...plugin })) }
    : derived.index;
  preservePluginSourceAdmissions(persistedIndex, snapshot);
  return {
    snapshot,
    source: "derived",
    diagnostics,
    discovery: derived.discovery,
    manifestRegistry: derived.manifestRegistry,
  };
}

export function loadPluginRegistrySnapshot(
  params: LoadPluginRegistryParams = {},
): PluginRegistrySnapshot {
  return loadPluginRegistrySnapshotWithMetadata(params).snapshot;
}

export async function inspectPluginRegistry(
  params: LoadInstalledPluginIndexParams & InstalledPluginIndexStoreOptions = {},
) {
  return withPluginCache(createPluginCache(), () => {
    const inspectionParams = resolveControlPlaneRegistryParams(params);
    const persisted = readPersistedInstalledPluginIndexSync(inspectionParams);
    const result = loadPluginRegistrySnapshotWithMetadata({
      ...inspectionParams,
      allowCurrent: false,
    });
    if (!persisted) {
      return {
        state: "missing" as const,
        refreshReasons: ["missing"],
        differences: [],
        persisted: null,
        current: result.snapshot,
      };
    }
    const fresh = result.source === "persisted";
    const differences = result.diagnostics.flatMap((diagnostic) => diagnostic.differences ?? []);
    const refreshReasons = fresh
      ? []
      : [...diffInstalledPluginIndexInvalidationReasons(persisted, result.snapshot)];
    if (!fresh && refreshReasons.length === 0) {
      refreshReasons.push(
        result.diagnostics.some(
          (diagnostic) => diagnostic.code === "persisted-registry-stale-policy",
        )
          ? "policy-changed"
          : "source-changed",
      );
    }
    return {
      state: fresh ? ("fresh" as const) : ("stale" as const),
      refreshReasons,
      differences,
      persisted,
      current: result.snapshot,
    };
  });
}
