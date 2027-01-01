import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { buildOrvadoImageGenerationProvider } from "./image-generation-provider.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildOrvadoVideoGenerationProvider } from "./video-generation-provider.js";

const PROVIDER_ID = "orvado";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Orvado Provider",
  description: "Bundled Orvado provider plugin",
  manifest,
  provider: {
    label: "Orvado",
    docsPath: "/providers/orvado",
    manifestAuth: {
      noteTitle: "Orvado",
      noteMessage: "Manage API keys at https://orvado.dev/dashboard",
    },
    catalog: {
      discoveryMode: "strict",
      allowExplicitBaseUrl: true,
      liveModelDiscovery: true,
    },
    augmentModelCatalog: ({ config }) =>
      readConfiguredProviderCatalogEntries({
        config,
        providerId: PROVIDER_ID,
      }),
    ...buildProviderReplayFamilyHooks({
      family: "openai-compatible",
      dropReasoningFromHistory: false,
    }),
    ...buildProviderToolCompatFamilyHooks("openai"),
  },
  register(api) {
    api.registerImageGenerationProvider(buildOrvadoImageGenerationProvider());
    api.registerVideoGenerationProvider(buildOrvadoVideoGenerationProvider());
  },
});
