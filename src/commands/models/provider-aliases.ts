import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveManifestModelCatalogProviderAliasMetadata } from "../../agents/embedded-agent-runner/model.manifest-alias.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadPluginManifestRegistryCore } from "../../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";

type ProviderAliasSource = {
  cfg: OpenClawConfig;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry">;
};

export function createModelCatalogProviderAliasCanonicalizer(params: ProviderAliasSource): {
  ref: <TRef extends { provider: string; model: string }>(ref: TRef) => TRef;
} {
  const plugins =
    params.metadataSnapshot?.manifestRegistry.plugins ??
    loadPluginManifestRegistryCore({ config: params.cfg }).plugins;
  return {
    ref: (ref) => {
      const { provider } = resolveManifestModelCatalogProviderAliasMetadata({
        cfg: params.cfg,
        plugins,
        provider: normalizeProviderId(ref.provider),
        modelId: ref.model,
      });
      return provider === ref.provider ? ref : { ...ref, provider };
    },
  };
}
