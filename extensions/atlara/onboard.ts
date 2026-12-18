import {
  buildManifestModelProviderConfig,
  readManifestProviderDefaultModelRef,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import { createProviderConnectionPresetAppliers } from "openclaw/plugin-sdk/provider-onboard";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const defaultModelRef = readManifestProviderDefaultModelRef(manifest, "atlara")!;

export const { applyConfig: applyAtlaraConfig } = createProviderConnectionPresetAppliers<[]>({
  primaryModelRef: defaultModelRef,
  resolveParams: () => {
    const provider = buildManifestModelProviderConfig({
      providerId: "atlara",
      catalog: manifest.modelCatalog.providers.atlara,
    });
    return {
      providerId: "atlara",
      api: "openai-completions",
      baseUrl: provider.baseUrl,
      catalogModels: () => provider.models,
      aliases: [{ modelRef: defaultModelRef, alias: "DeepSeek V4.1 Flash" }],
    };
  },
});
