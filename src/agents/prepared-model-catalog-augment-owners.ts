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
}): { withInput: string[]; withoutInput: string[] } {
  const { metadata, config } = params;
  const inputProviders = new Set(
    [
      ...params.providerIds,
      ...Object.keys(config.models?.providers ?? {}),
      ...collectConfiguredModelRefValues(config).map((ref) => ref.split("/", 1)[0]!),
    ].map(normalizeProviderId),
  );
  const normalizedConfig = normalizePluginsConfig(config.plugins);
  const withInput: string[] = [];
  const withoutInput: string[] = [];
  for (const plugin of metadata.plugins) {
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
      continue;
    }
    const catalog = plugin.modelCatalog;
    const catalogProviders = Object.keys(catalog?.providers ?? {});
    const hasInput =
      plugin.origin !== "bundled" ||
      catalogProviders.some((provider) => {
        const discovery = catalog?.discovery?.[provider];
        return discovery !== "runtime" && discovery !== "refreshable";
      }) ||
      [...plugin.providers, ...catalogProviders, ...Object.keys(catalog?.aliases ?? {})].some(
        (provider) => inputProviders.has(normalizeProviderId(provider)),
      );
    (hasInput ? withInput : withoutInput).push(plugin.id);
  }
  const byId = (left: string, right: string) => left.localeCompare(right);
  return { withInput: withInput.toSorted(byId), withoutInput: withoutInput.toSorted(byId) };
}
