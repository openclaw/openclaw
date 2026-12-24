import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";

export function isKnownModelCatalogProvider(params: {
  provider: string;
  config: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
  catalog: readonly { provider: string }[];
  pluginRegistry?: Pick<PluginRegistry, "agentHarnesses"> | null;
  normalizeProvider?: (provider: string) => string;
}): boolean {
  const { config, metadataSnapshot } = params;
  const normalizeProvider =
    params.normalizeProvider ??
    createPreparedModelCatalogProviderNormalizer(metadataSnapshot, config);
  const provider = normalizeProvider(params.provider);
  const decisionProviderIds = (
    metadataSnapshot.owners.contracts.get("decisionProviders") ?? []
  ).flatMap(
    (pluginId) => metadataSnapshot.byPluginId.get(pluginId)?.contracts?.decisionProviders ?? [],
  );
  const knownProviders = new Set(
    [
      ...metadataSnapshot.owners.providers.keys(),
      ...metadataSnapshot.owners.modelCatalogProviders.keys(),
      ...decisionProviderIds,
      ...Object.keys(config.models?.providers ?? {}),
      ...params.catalog.map((entry) => entry.provider),
    ].map(normalizeProvider),
  );
  return (
    knownProviders.has(provider) ||
    (config.plugins?.enabled !== false &&
      params.pluginRegistry?.agentHarnesses.some(({ harness }) =>
        harness.modelCatalogProviderIds?.some((id) => normalizeProvider(id) === provider),
      ) === true)
  );
}
