import { resolveBundledCompatActivationInputs } from "./activation-context.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import type { PluginLoadOptions } from "./loader.js";
import { loadManifestMetadataSnapshot } from "./manifest-contract-eligibility.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.js";
import { getPluginCache, type PluginCache } from "./plugin-cache.js";
import { sortPluginEntriesById } from "./plugin-entry-order.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createPluginIdScopeSet, normalizePluginIdScope } from "./plugin-scope.js";
import type { PluginRegistry } from "./registry-types.js";

export type WebProviderOrigin = PluginManifestRecord["origin"] | "bundled-or-official";

type WebProviderContract = "webSearchProviders" | "webFetchProviders";
type WebProviderConfigKey = "webSearch" | "webFetch";

type WebProviderCandidateResolution = {
  pluginIds: string[] | undefined;
  manifestRecords?: readonly PluginManifestRecord[];
};

function pluginManifestDeclaresProviderConfig(
  record: PluginManifestRecord,
  configKey: WebProviderConfigKey,
  contract: WebProviderContract,
): boolean {
  if ((record.contracts?.[contract]?.length ?? 0) > 0) {
    return true;
  }
  const configUiHintKeys = Object.keys(record.configUiHints ?? {});
  if (configUiHintKeys.some((key) => key === configKey || key.startsWith(`${configKey}.`))) {
    return true;
  }
  const properties = record.configSchema?.properties;
  return typeof properties === "object" && properties !== null && configKey in properties;
}

function loadInstalledWebProviderManifestRecords(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  pluginIds?: readonly string[];
}): readonly PluginManifestRecord[] {
  const records = loadManifestMetadataSnapshot({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
  }).plugins;
  const pluginIdSet = createPluginIdScopeSet(params.pluginIds);
  return pluginIdSet ? records.filter((plugin) => pluginIdSet.has(plugin.id)) : records;
}

export function resolveManifestDeclaredWebProviderCandidatePluginIds(
  params: Parameters<typeof resolveManifestDeclaredWebProviderCandidates>[0],
): string[] | undefined {
  return resolveManifestDeclaredWebProviderCandidates(params).pluginIds;
}

export function resolveManifestDeclaredWebProviderCandidates(params: {
  contract: WebProviderContract;
  configKey: WebProviderConfigKey;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  onlyPluginIds?: readonly string[];
  origin?: WebProviderOrigin;
  manifestRecords?: readonly PluginManifestRecord[];
}): WebProviderCandidateResolution {
  const scopedPluginIds = normalizePluginIdScope(params.onlyPluginIds);
  if (scopedPluginIds?.length === 0) {
    return { pluginIds: [] };
  }
  const onlyPluginIdSet = createPluginIdScopeSet(scopedPluginIds);
  const manifestRecords =
    params.manifestRecords ??
    loadInstalledWebProviderManifestRecords({
      ...params,
      pluginIds: scopedPluginIds,
    });
  const ids = manifestRecords
    .filter(
      (plugin) =>
        (params.origin === "bundled-or-official"
          ? plugin.origin === "bundled" || plugin.trustedOfficialInstall === true
          : !params.origin || plugin.origin === params.origin) &&
        (!onlyPluginIdSet || onlyPluginIdSet.has(plugin.id)) &&
        pluginManifestDeclaresProviderConfig(plugin, params.configKey, params.contract),
    )
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
  if (ids.length > 0) {
    return { pluginIds: ids, manifestRecords };
  }
  if (params.origin || scopedPluginIds !== undefined) {
    return { pluginIds: [], manifestRecords };
  }
  return { pluginIds: undefined, manifestRecords };
}

const manifestRecordRegistries = new WeakMap<
  PluginCache,
  WeakMap<readonly PluginManifestRecord[], PluginManifestRegistry>
>();

function getManifestRecordsRegistry(
  records: readonly PluginManifestRecord[],
): PluginManifestRegistry {
  const owner = getPluginCache();
  let views = manifestRecordRegistries.get(owner);
  if (!views) {
    views = new WeakMap();
    manifestRecordRegistries.set(owner, views);
  }
  let registry = views.get(records);
  if (!registry) {
    registry = { plugins: [...records], diagnostics: [] };
    views.set(records, registry);
  }
  return registry;
}

export function resolveBundledWebProviderResolutionConfig(params: {
  contract: WebProviderContract;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  manifestRecords?: readonly PluginManifestRecord[];
}): {
  config: PluginLoadOptions["config"];
  activationSourceConfig?: PluginLoadOptions["config"];
  autoEnabledReasons: Record<string, string[]>;
  manifestRecords?: readonly PluginManifestRecord[];
} {
  const currentSnapshot = getCurrentPluginMetadataSnapshot({
    config: params.config,
    env: params.env,
    workspaceDir: params.workspaceDir,
    allowWorkspaceScopedSnapshot: true,
  });
  let manifestRecords = params.manifestRecords ?? currentSnapshot?.plugins;
  const activation = resolveBundledCompatActivationInputs({
    rawConfig: params.config,
    env: params.env,
    workspaceDir: params.workspaceDir,
    applyAutoEnable: true,
    manifestRegistry:
      manifestRecords && manifestRecords !== currentSnapshot?.plugins
        ? getManifestRecordsRegistry(manifestRecords)
        : currentSnapshot?.manifestRegistry,
    ...(currentSnapshot?.discovery ? { discovery: currentSnapshot.discovery } : {}),
    resolveBundledPluginIds: () => {
      manifestRecords ??= loadInstalledWebProviderManifestRecords(params);
      return manifestRecords
        .filter(
          (plugin) =>
            plugin.origin === "bundled" && (plugin.contracts?.[params.contract]?.length ?? 0) > 0,
        )
        .map((plugin) => plugin.id)
        .toSorted((left, right) => left.localeCompare(right));
    },
  });

  return {
    config: activation.config,
    activationSourceConfig: activation.activationSourceConfig,
    autoEnabledReasons: activation.autoEnabledReasons,
    manifestRecords,
  };
}

const bundledOrOfficialProviders = new WeakSet<object>();

export function isBundledOrOfficialWebProvider(provider: object): boolean {
  return bundledOrOfficialProviders.has(provider);
}

export function mapRegistryProviders<TProvider extends { id: string }>(params: {
  registry: PluginRegistry;
  entries: readonly { pluginId: string; source: string; provider: TProvider }[];
  onlyPluginIds?: readonly string[];
}): Array<TProvider & { pluginId: string }> {
  const onlyPluginIdSet = createPluginIdScopeSet(normalizePluginIdScope(params.onlyPluginIds));
  return sortPluginEntriesById(
    params.entries
      .filter((entry) => !onlyPluginIdSet || onlyPluginIdSet.has(entry.pluginId))
      .map(({ pluginId, source, provider }) => {
        const record = params.registry.plugins.find((entry) => entry.id === pluginId);
        const instance = record && getPluginInstance(record);
        const entry = Object.assign({}, instance?.wrap(provider) ?? provider, { pluginId });
        if (
          record &&
          record.source === source &&
          (record.origin === "bundled" || record.trustedOfficialInstall)
        ) {
          bundledOrOfficialProviders.add(entry);
        }
        return entry;
      }),
  );
}
