/** Public installed-plugin-index API for load, refresh, policy hash, and invalidation checks. */
import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfigCapture } from "../config/runtime-config-capture-state.js";
import type { OpenClawConfig } from "../config/types.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { withBundledPluginEnablementCompat } from "./bundled-compat.js";
import { isBundledProviderCompatPlugin } from "./bundled-provider-compat.js";
import {
  createPluginActivationSource,
  normalizePluginsConfig,
  normalizePackEntryConfig,
  resolveEffectiveEnableState,
  resolveEffectivePluginActivationState,
  type PluginActivationConfigSource,
} from "./config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import { discoverOpenClawPlugins, type PluginDiscoveryResult } from "./discovery.js";
import { bindInstalledPackEntries, type PackEntryNames } from "./installed-pack-entry.js";
import { hasConfigPathActivationMetadataMigration } from "./installed-plugin-index-config-path-scope.js";
import { getInstalledPluginIndexFacts } from "./installed-plugin-index-facts.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import {
  isInstalledPluginIndexInstallOwnerAmbiguous,
  resolveInstalledPluginIndexInstallOwner,
} from "./installed-plugin-index-install-owner.js";
import { normalizeInstallRecordMap } from "./installed-plugin-index-install-records.js";
import {
  resolveCompatRegistryVersion,
  resolveInstalledPluginIndexPolicyHash,
} from "./installed-plugin-index-policy.js";
import {
  buildInstalledPluginIndexRecords,
  type InstalledPluginIndexInventoryRecord,
} from "./installed-plugin-index-record-builder.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import {
  INSTALLED_PLUGIN_INDEX_MIGRATION_VERSION,
  INSTALLED_PLUGIN_INDEX_VERSION,
  INSTALLED_PLUGIN_INDEX_WARNING,
  type InstalledPluginIndex,
  type InstalledPluginIndexRecord,
  type InstalledPluginIndexRefreshReason,
  type LoadInstalledPluginIndexParams,
  type RefreshInstalledPluginIndexParams,
} from "./installed-plugin-index-types.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "./manifest-registry.js";
import { readPackEntryAlias } from "./pack-entry-alias.js";
import { getPluginCache } from "./plugin-cache.js";
import { createPackEntryIdNormalizer } from "./plugin-manifest-id-normalizer.js";
import { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";

export {
  INSTALLED_PLUGIN_INDEX_MIGRATION_VERSION,
  INSTALLED_PLUGIN_INDEX_VERSION,
  INSTALLED_PLUGIN_INDEX_WARNING,
} from "./installed-plugin-index-types.js";
export type {
  InstalledPluginIndex,
  InstalledPluginIndexRecord,
  InstalledPluginIndexRefreshReason,
  InstalledPluginInstallRecordInfo,
  LoadInstalledPluginIndexParams,
  RefreshInstalledPluginIndexParams,
} from "./installed-plugin-index-types.js";
export { extractPluginInstallRecordsFromInstalledPluginIndex } from "./installed-plugin-index-install-records.js";
export { hasMissingConfigPathActivationMetadata } from "./installed-plugin-index-config-path-scope.js";
export { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";

function buildInstalledPluginIndex(
  params: LoadInstalledPluginIndexParams & { refreshReason?: InstalledPluginIndexRefreshReason },
): {
  index: InstalledPluginIndex;
  discovery: PluginDiscoveryResult | undefined;
  manifestRegistry: PluginManifestRegistry;
} {
  const env = params.env ?? process.env;
  const installRecords = normalizeInstallRecordMap(
    params.installRecords ??
      loadInstalledPluginIndexInstallRecordsSync({
        env,
        ...(params.stateDir ? { stateDir: params.stateDir } : {}),
        ...(params.pluginIndexFilePath ? { filePath: params.pluginIndexFilePath } : {}),
      }),
  );
  const baseDiscovery = params.candidates
    ? { candidates: params.candidates, diagnostics: params.diagnostics ?? [] }
    : (params.discovery ??
      discoverOpenClawPlugins({
        workspaceDir: params.workspaceDir,
        extraPaths: normalizePluginsConfig(params.config?.plugins).loadPaths,
        env,
        installRecords,
      }));
  const discovery =
    !params.candidates && params.diagnostics?.length
      ? {
          ...baseDiscovery,
          diagnostics: [...baseDiscovery.diagnostics, ...params.diagnostics],
        }
      : baseDiscovery;
  // Captured configs and discovery belong to one immutable operation generation.
  // Workspace-local candidates stay in the key; empty workspaces share physical inventory.
  const config = params.config;
  const cache =
    config &&
    getRuntimeConfigCapture(config) &&
    !params.candidates &&
    !params.discovery &&
    !params.refreshReason
      ? getPluginCache().metadata.derivedIndexes
      : undefined;
  const registryPath = resolveInstalledPluginIndexStorePath({
    env,
    stateDir: params.stateDir,
    filePath: params.pluginIndexFilePath,
  });
  const hostContractVersion = resolveCompatibilityHostVersion(env);
  const compatRegistryVersion = resolveCompatRegistryVersion();
  const key = cache
    ? hashJson({
        discovery,
        installRecords,
        registryPath,
        hostContractVersion,
        compatRegistryVersion,
        artifactPreservingReadOnly: params.artifactPreservingReadOnly === true,
        env: resolvePluginMetadataEnvFingerprint(env),
        policy: resolveInstalledPluginIndexPolicyHash(config, env, {
          artifactPreservingReadOnly: params.artifactPreservingReadOnly,
        }),
      })
    : undefined;
  const cached = config && key ? cache?.get(config)?.get(key) : undefined;
  if (cached) {
    const { workspaceDir: _workspaceDir, ...payload } = cached.index;
    const index = freezeTrustedJsonSnapshot({
      ...payload,
      generatedAtMs: (params.now?.() ?? new Date()).getTime(),
      ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
    });
    const sourceFacts = getInstalledPluginIndexFacts(cached.index);
    const facts = getInstalledPluginIndexFacts(index);
    // Workspace and capture time do not change the inventory fingerprint.
    if (facts && sourceFacts?.fingerprint) {
      facts.fingerprint = sourceFacts.fingerprint;
    }
    return { index, discovery, manifestRegistry: cached.manifestRegistry };
  }
  const registry = loadPluginManifestRegistryCore({
    registryPath,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
    candidates: discovery.candidates,
    diagnostics: discovery.diagnostics,
    installRecords,
  });
  const diagnostics = [...(registry.diagnostics ?? [])];
  const generatedAtMs = (params.now?.() ?? new Date()).getTime();
  const plugins = projectInstalledPluginIndexPolicy({
    plugins: buildInstalledPluginIndexRecords({
      candidates: discovery.candidates,
      registry,
      env,
      diagnostics,
      installRecords,
    }),
    config: params.config,
    env,
    artifactPreservingReadOnly: params.artifactPreservingReadOnly,
  });

  let index: InstalledPluginIndex = {
    version: INSTALLED_PLUGIN_INDEX_VERSION,
    warning: INSTALLED_PLUGIN_INDEX_WARNING,
    hostContractVersion,
    compatRegistryVersion,
    migrationVersion: INSTALLED_PLUGIN_INDEX_MIGRATION_VERSION,
    policyHash: resolveInstalledPluginIndexPolicyHash(params.config, env, {
      artifactPreservingReadOnly: params.artifactPreservingReadOnly,
    }),
    generatedAtMs,
    ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
    ...(params.refreshReason ? { refreshReason: params.refreshReason } : {}),
    installRecords,
    plugins,
    diagnostics,
  };
  if (cache && key && config) {
    let entries = cache.get(config);
    if (!entries) {
      cache.set(config, (entries = new Map()));
    }
    // Parsing retains passthrough install-record values; own them before freezing.
    index = freezeTrustedJsonSnapshot(structuredClone(index));
    entries.set(key, { index, manifestRegistry: registry });
    pruneMapToMaxSize(entries, 64);
  }
  return {
    index,
    discovery: params.candidates ? undefined : discovery,
    manifestRegistry: registry,
  };
}

/** The read projection never owns the database row or the user's config. */
export function projectInstalledPackIndex(
  index: InstalledPluginIndex,
  config?: OpenClawConfig,
  env = process.env,
): InstalledPluginIndex {
  if (!index.plugins.some((row) => row.pluginId.includes("/"))) {
    return index;
  }
  const bound = bindInstalledPackEntries(index.plugins, env);
  if (!bound.names.length && !bound.unresolved.size) {
    return index;
  }
  const eligible = bound.unresolved.size
    ? bound.plugins.filter((row) => !bound.unresolved.has(row))
    : bound.plugins;
  const plugins = config
    ? projectBoundPluginPolicy({ plugins: eligible, config, env }, bound.names)
    : eligible;
  if (
    !bound.unresolved.size &&
    bound.plugins.every((row, i) => row === index.plugins[i] && row.enabled === plugins[i]?.enabled)
  ) {
    return index;
  }
  return {
    ...index,
    plugins,
    diagnostics: bound.unresolved.size
      ? [
          ...index.diagnostics,
          ...Array.from(bound.unresolved, (row) => ({
            level: "warn" as const,
            pluginId: row.pluginId,
            source: row.rootDir,
            message: `Unresolved plugin entry ID "${row.pluginId}": no package declaration links it to the indexed file.`,
          })),
        ]
      : index.diagnostics,
  };
}

/**
 * Activation is the only config-owned index fact. A policy change re-projects the
 * same disk inventory in memory; only install, uninstall or source changes rescan.
 */
type PluginIndexPolicyParams = {
  plugins: readonly InstalledPluginIndexInventoryRecord[];
  config?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  artifactPreservingReadOnly?: boolean;
};

export function projectInstalledPluginIndexPolicy(
  params: PluginIndexPolicyParams,
): InstalledPluginIndexRecord[] {
  const bound = bindInstalledPackEntries(params.plugins, params.env);
  return projectBoundPluginPolicy(
    { ...params, plugins: bound.plugins },
    bound.names,
    bound.unresolved,
  );
}

function projectBoundPluginPolicy(
  params: PluginIndexPolicyParams,
  names: readonly PackEntryNames[],
  unresolved?: ReadonlySet<InstalledPluginIndexInventoryRecord>,
): InstalledPluginIndexRecord[] {
  const resolve = names.length
    ? createPackEntryIdNormalizer(
        names,
        params.plugins.map((row) => row.pluginId),
      )
    : undefined;
  const isEnabled = prepareIndexEnablement(
    params,
    params.plugins.filter(isInstalledBundledProvider).map((plugin) => plugin.pluginId),
    resolve,
  );
  return params.plugins.map((plugin) =>
    Object.assign({}, plugin, {
      enabled: !unresolved?.has(plugin) && isEnabled(plugin),
    }),
  );
}

function prepareIndexEnablement(
  params: Omit<PluginIndexPolicyParams, "plugins">,
  bundledProviderIds: string[],
  resolve?: (id: string) => string,
) {
  const activationConfig = withBundledPluginEnablementCompat({
    config: params.config,
    env: params.env,
    artifactPreservingReadOnly: params.artifactPreservingReadOnly,
    pluginIds: bundledProviderIds,
    activation: "defaults",
  });
  const config = normalizePackEntryConfig(activationConfig?.plugins, resolve);
  return (plugin: InstalledPluginIndexInventoryRecord) =>
    resolveEffectiveEnableState({
      id: plugin.pluginId,
      origin: plugin.origin,
      channelIds: plugin.contributions?.channels,
      config,
      rootConfig: activationConfig,
      enabledByDefault: isPluginEnabledByDefaultForPlatform(plugin),
    }).enabled;
}

/** Source refreshes can republish released row keys under their original config policy. */
export function prepareStoredPackEntryEnablement(
  index: InstalledPluginIndex,
  params: Pick<LoadInstalledPluginIndexParams, "config" | "env" | "artifactPreservingReadOnly">,
) {
  if (!params.config || index.refreshReason !== "source-changed") {
    return undefined;
  }
  return prepareIndexEnablement(
    { ...params, env: params.env ?? process.env },
    index.plugins
      .filter(isInstalledBundledProvider)
      .map((row) => readPackEntryAlias(row) ?? row.pluginId),
  );
}

export function loadInstalledPluginIndex(
  params: LoadInstalledPluginIndexParams = {},
): InstalledPluginIndex {
  return buildInstalledPluginIndex(params).index;
}

export function loadInstalledPluginIndexWithDiscovery(
  params: LoadInstalledPluginIndexParams = {},
): {
  index: InstalledPluginIndex;
  discovery: PluginDiscoveryResult | undefined;
  manifestRegistry: PluginManifestRegistry;
} {
  return buildInstalledPluginIndex(params);
}

/** True when a persisted index cannot represent the requested workspace discovery scope. */
export function hasInstalledPluginIndexWorkspaceScopeMismatch(
  index: InstalledPluginIndex,
  workspaceDir: string | undefined,
): boolean {
  if (workspaceDir !== undefined) {
    return index.workspaceDir !== workspaceDir;
  }
  return (
    index.workspaceDir !== undefined ||
    index.plugins.some((plugin) => plugin.origin === "workspace")
  );
}

export function refreshInstalledPluginIndex(
  params: RefreshInstalledPluginIndexParams,
): InstalledPluginIndex {
  return buildInstalledPluginIndex({ ...params, refreshReason: params.reason }).index;
}

export function isInstalledPluginEnabled(
  index: InstalledPluginIndex,
  pluginId: string,
  config?: OpenClawConfig,
  env?: NodeJS.ProcessEnv,
): boolean {
  return createInstalledPluginEnabledPredicate(index.plugins, config, env)(pluginId);
}

function isInstalledBundledProvider(record: InstalledPluginIndexInventoryRecord): boolean {
  return isBundledProviderCompatPlugin({
    origin: record.origin,
    providers: record.contributions?.providers,
    contracts: record.contributions?.contracts,
  });
}

/** Prepare live policy for one synchronous operation, never across config/root changes. */
export function createInstalledPluginEnabledPredicate(
  plugins: readonly InstalledPluginIndexRecord[],
  config?: OpenClawConfig,
  env?: NodeJS.ProcessEnv,
): (pluginId: string) => boolean {
  const packNames = bindInstalledPackEntries(plugins, env ?? process.env);
  const normalize = createPackEntryIdNormalizer(
    packNames.names,
    packNames.plugins.map((row) => row.pluginId),
  );
  let source: PluginActivationConfigSource | undefined;
  let bundledSource: PluginActivationConfigSource | undefined;
  let records: Map<string, InstalledPluginIndexRecord> | undefined;
  return (pluginId) => {
    if (!records) {
      records = new Map();
      // Inventory is fixed for this operation; retain the first duplicate like find().
      for (const entry of packNames.plugins) {
        if (!records.has(entry.pluginId)) {
          records.set(entry.pluginId, entry);
        }
      }
    }
    const record = records.get(normalize?.(pluginId) ?? pluginId);
    if (!record || packNames.unresolved.has(record) || !config) {
      return Boolean(record && !packNames.unresolved.has(record) && record.enabled);
    }
    let activationSource: PluginActivationConfigSource;
    if (isInstalledBundledProvider(record)) {
      if (!bundledSource) {
        const bundledConfig =
          withBundledPluginEnablementCompat({
            config,
            env,
            pluginIds: plugins.filter(isInstalledBundledProvider).map((entry) => entry.pluginId),
            activation: "defaults",
          }) ?? config;
        // Provider compat may extend an allowlist; non-provider owners must retain the original.
        bundledSource =
          bundledConfig === config
            ? (source ??= createPluginActivationSource({
                config,
                plugins: normalizePackEntryConfig(config.plugins, normalize),
              }))
            : createPluginActivationSource({
                config: bundledConfig,
                plugins: normalizePackEntryConfig(bundledConfig.plugins, normalize),
              });
      }
      activationSource = bundledSource;
    } else {
      activationSource = source ??= createPluginActivationSource({
        config,
        plugins: normalizePackEntryConfig(config.plugins, normalize),
      });
    }
    return resolveEffectivePluginActivationState({
      id: record.pluginId,
      origin: record.origin,
      channelIds: record.contributions?.channels,
      config: activationSource.plugins,
      rootConfig: activationSource.rootConfig,
      activationSource,
      enabledByDefault: isPluginEnabledByDefaultForPlatform(record),
    }).enabled;
  };
}

export function diffInstalledPluginIndexInvalidationReasons(
  previous: InstalledPluginIndex,
  current: InstalledPluginIndex,
): readonly InstalledPluginIndexRefreshReason[] {
  const reasons = new Set<InstalledPluginIndexRefreshReason>();
  if (previous.version !== current.version) {
    reasons.add("missing");
  }
  if (previous.hostContractVersion !== current.hostContractVersion) {
    reasons.add("host-contract-changed");
  }
  if (previous.compatRegistryVersion !== current.compatRegistryVersion) {
    reasons.add("compat-registry-changed");
  }
  if (previous.migrationVersion !== current.migrationVersion) {
    reasons.add("migration");
  }
  if (previous.policyHash !== current.policyHash) {
    reasons.add("policy-changed");
  }
  if (hashJson(previous.installRecords ?? {}) !== hashJson(current.installRecords ?? {})) {
    reasons.add("source-changed");
  }

  const previousByPluginId = new Map(previous.plugins.map((plugin) => [plugin.pluginId, plugin]));
  const currentByPluginId = new Map(current.plugins.map((plugin) => [plugin.pluginId, plugin]));
  for (const [pluginId, previousPlugin] of previousByPluginId) {
    const currentPlugin = currentByPluginId.get(pluginId);
    if (!currentPlugin) {
      reasons.add("source-changed");
      continue;
    }
    if (
      previousPlugin.rootDir !== currentPlugin.rootDir ||
      previousPlugin.manifestPath !== currentPlugin.manifestPath ||
      previousPlugin.source !== currentPlugin.source ||
      previousPlugin.setupSource !== currentPlugin.setupSource ||
      resolveInstalledPluginIndexInstallOwner(previousPlugin) !==
        resolveInstalledPluginIndexInstallOwner(currentPlugin) ||
      isInstalledPluginIndexInstallOwnerAmbiguous(previousPlugin) !==
        isInstalledPluginIndexInstallOwnerAmbiguous(currentPlugin) ||
      previousPlugin.installRecordHash !== currentPlugin.installRecordHash ||
      !isDeepStrictEqual(previousPlugin.sourceSnapshot, currentPlugin.sourceSnapshot)
    ) {
      reasons.add("source-changed");
    }
    if (previousPlugin.enabled !== currentPlugin.enabled) {
      reasons.add("policy-changed");
    }
    if (
      hasConfigPathActivationMetadataMigration({
        previous: previousPlugin,
        current: currentPlugin,
      })
    ) {
      reasons.add("migration");
    }
    if (
      previousPlugin.manifestHash !== currentPlugin.manifestHash ||
      previousPlugin.doctorContractHash !== currentPlugin.doctorContractHash
    ) {
      reasons.add("stale-manifest");
    }
    if (
      previousPlugin.packageVersion !== currentPlugin.packageVersion ||
      previousPlugin.packageJson?.path !== currentPlugin.packageJson?.path ||
      previousPlugin.packageJson?.hash !== currentPlugin.packageJson?.hash
    ) {
      reasons.add("stale-package");
    }
  }
  for (const [pluginId, plugin] of currentByPluginId) {
    if (!previousByPluginId.has(pluginId) && plugin.enabled) {
      reasons.add("source-changed");
    }
  }

  return Array.from(reasons).toSorted((left, right) => left.localeCompare(right));
}
