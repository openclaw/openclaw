import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { resolveOwningPluginIdsForProviderRef } from "../plugins/providers.js";
import { supportsExplicitNoAuthApi } from "./model-auth-markers.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { normalizeProviderMapKeys } from "./models-config.merge.js";

export type ProviderDiscoveryScope = ReadonlyMap<string, readonly string[]>;
export type CustomCatalogTarget = {
  provider: ModelProviderConfig;
  missingWindowIds: ReadonlySet<string>;
  missingSizeIds: ReadonlySet<string>;
};

function needsModelSize(model: ModelProviderConfig["models"][number]) {
  return model.parameterCount === undefined && model.inference?.chat !== false;
}

export function customDiscoveryModels(provider: ModelProviderConfig) {
  if (provider.auth !== "none" || !provider.baseUrl) {
    return [];
  }
  return (provider.models ?? []).filter((model) => {
    const api = model.api ?? provider.api;
    return (
      (model.contextWindow === undefined || needsModelSize(model)) &&
      supportsExplicitNoAuthApi(api) &&
      modelTransportRoutesPhysicallyMatch({ api, baseUrl: provider.baseUrl }, model)
    );
  });
}

export function resolveImplicitProviderDiscoveryScope(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "owners"> &
    Partial<Pick<PluginMetadataSnapshot, "manifestRegistry" | "pluginIds">>;
  providerDiscoveryProviderIds?: readonly string[];
  explicitProviders?: Record<string, ModelProviderConfig> | null;
  customTargets?: Map<string, CustomCatalogTarget>;
}): ProviderDiscoveryScope | undefined {
  const { config, workspaceDir, pluginMetadataSnapshot } = params;
  const env = params.env ?? process.env;
  let providerIds: string[];
  if (params.providerDiscoveryProviderIds !== undefined) {
    providerIds = normalizeStringEntries([...params.providerDiscoveryProviderIds])
      .map(normalizeProviderId)
      .filter(Boolean);
  } else {
    const live =
      env.OPENCLAW_LIVE_TEST === "1" || env.OPENCLAW_LIVE_GATEWAY === "1" || env.LIVE === "1";
    if (!live) {
      return undefined;
    }
    const rawValues = [
      env.OPENCLAW_LIVE_PROVIDERS?.trim(),
      env.OPENCLAW_LIVE_GATEWAY_PROVIDERS?.trim(),
    ].filter((value): value is string => Boolean(value && value !== "all"));
    if (rawValues.length === 0) {
      return undefined;
    }
    providerIds = normalizeStringEntries(rawValues.flatMap((value) => value.split(",")))
      .map(normalizeProviderId)
      .filter(Boolean);
    if (providerIds.length === 0) {
      return undefined;
    }
  }

  const providerIdsByPluginId = new Map<string, string[]>();
  // A projected registry may omit the owner. Preserve discovery outside its selection.
  const manifestRegistry =
    pluginMetadataSnapshot?.pluginIds === undefined
      ? pluginMetadataSnapshot?.manifestRegistry
      : undefined;
  const declared = normalizeProviderMapKeys(params.explicitProviders ?? config?.models?.providers);
  for (const id of new Set(providerIds)) {
    const metadataOwners = new Set<string>();
    if (pluginMetadataSnapshot) {
      for (const ownerMap of [
        pluginMetadataSnapshot.owners.providers,
        pluginMetadataSnapshot.owners.modelCatalogProviders,
        pluginMetadataSnapshot.owners.setupProviders,
        pluginMetadataSnapshot.owners.cliBackends,
      ]) {
        if (!ownerMap) {
          continue;
        }
        for (const [ownedId, pluginIds] of ownerMap) {
          if (normalizeProviderId(ownedId) === id) {
            for (const pluginId of pluginIds) {
              metadataOwners.add(pluginId);
            }
          }
        }
      }
    }
    const owners =
      metadataOwners.size > 0
        ? [...metadataOwners].toSorted((left, right) => left.localeCompare(right))
        : (resolveOwningPluginIdsForProviderRef({
            provider: id,
            config,
            workspaceDir,
            env,
            manifestRegistry,
          }) ?? []);
    const provider = declared[id];
    if (owners.length === 0 && provider) {
      const models = customDiscoveryModels(provider);
      if (models.length) {
        params.customTargets?.set(id, {
          provider,
          missingWindowIds: new Set(
            models.filter((model) => model.contextWindow === undefined).map((model) => model.id),
          ),
          missingSizeIds: new Set(models.filter(needsModelSize).map((model) => model.id)),
        });
        continue;
      }
    }
    for (const pluginId of owners.length > 0 ? owners : [id]) {
      const ownedProviderIds = providerIdsByPluginId.get(pluginId) ?? [];
      if (!ownedProviderIds.includes(id)) {
        ownedProviderIds.push(id);
        providerIdsByPluginId.set(pluginId, ownedProviderIds);
      }
    }
  }
  return new Map(
    [...providerIdsByPluginId.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
  );
}

export function resolvePreparedProviderDiscoveryScope(params: {
  config: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  pluginMetadataSnapshot: Pick<PluginMetadataSnapshot, "owners" | "manifestRegistry" | "pluginIds">;
  providerDiscoveryProviderIds: readonly string[];
  customTargets?: Map<string, CustomCatalogTarget>;
}) {
  const discoveryScope = resolveImplicitProviderDiscoveryScope(params);
  const discoveryPluginIds = [...(discoveryScope?.keys() ?? [])].filter((id) =>
    params.pluginMetadataSnapshot.manifestRegistry.plugins.some((plugin) => plugin.id === id),
  );
  const ownedProviderIds = new Set(
    discoveryPluginIds.flatMap((id) => discoveryScope?.get(id) ?? []),
  );
  return { discoveryScope, discoveryPluginIds, ownedProviderIds };
}
