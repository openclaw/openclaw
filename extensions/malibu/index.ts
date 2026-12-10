import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { createProviderConnectionPresetAppliers } from "openclaw/plugin-sdk/provider-onboard";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { buildMalibuProvider, MALIBU_DEFAULT_MODEL_REF } from "./models.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "malibu";
const malibuProvider = buildMalibuProvider();

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Malibu Provider",
  description: "Malibu OpenAI-compatible provider plugin",
  manifest,
  provider: {
    label: "Malibu",
    docsPath: "/providers/malibu",
    envVars: ["MALIBU_API_KEY"],
    manifestAuth: {
      defaultModel: MALIBU_DEFAULT_MODEL_REF,
      applyConfig: createProviderConnectionPresetAppliers<[]>({
        primaryModelRef: MALIBU_DEFAULT_MODEL_REF,
        resolveParams: () => ({
          providerId: PROVIDER_ID,
          api: "openai-completions",
          baseUrl: malibuProvider.baseUrl,
          catalogModels: () => malibuProvider.models,
          aliases: [{ modelRef: MALIBU_DEFAULT_MODEL_REF, alias: "DeepSeek V4.1 Flash" }],
        }),
      }).applyConfig,
      noteTitle: "Malibu",
      noteMessage:
        "Create an API key at https://malibu.tech/console/keys (1M free tokens/day on GLM 5.3 Flash Uncensored, no card required).",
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
    isModernModelRef: () => true,
  },
});
