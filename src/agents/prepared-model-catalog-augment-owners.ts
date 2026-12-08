import { collectConfiguredModelRefValues } from "@openclaw/model-catalog-core/configured-model-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { isManifestPluginAvailableForControlPlane } from "../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { manifestPluginResolvesRuntimeModelCatalogAugment } from "../plugins/providers.js";

export function listCatalogAugmentPluginIds(params: {
  metadata: PluginMetadataSnapshot;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  providerIds: readonly string[];
  retainedCatalogPluginIds?: ReadonlySet<string>;
}): string[] {
  const { metadata, config } = params;
  const inputProviders = new Set(
    [
      ...params.providerIds,
      ...Object.keys(config.models?.providers ?? {}),
      ...collectConfiguredModelRefValues(config).map((ref) => ref.split("/", 1)[0]!),
    ].map(normalizeProviderId),
  );
  const normalizedConfig = normalizePluginsConfig(config.plugins);
  return metadata.plugins
    .filter((plugin) => {
      if (
        !manifestPluginResolvesRuntimeModelCatalogAugment(plugin) ||
        !isManifestPluginAvailableForControlPlane({
          snapshot: metadata,
          plugin,
          config,
          normalizedConfig,
          ...(params.env ? { env: params.env } : {}),
        })
      ) {
        return false;
      }
      const catalog = plugin.modelCatalog;
      const catalogProviders = Object.keys(catalog?.providers ?? {});
      return (
        params.retainedCatalogPluginIds?.has(plugin.id) === true ||
        catalogProviders.some((provider) => {
          const discovery = catalog?.discovery?.[provider];
          return discovery !== "runtime" && discovery !== "refreshable";
        }) ||
        [...plugin.providers, ...catalogProviders, ...Object.keys(catalog?.aliases ?? {})].some(
          (provider) => inputProviders.has(normalizeProviderId(provider)),
        )
      );
    })
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}
