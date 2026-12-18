import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { HUGGINGFACE_BASE_URL } from "./models.js";
import { applyHuggingfaceConnectionConfig, HUGGINGFACE_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildHuggingfaceProvider } from "./provider-catalog.js";

const PROVIDER_ID = "huggingface";

function isRouter(baseUrl: string) {
  return baseUrl.replace(/\/+$/, "") === HUGGINGFACE_BASE_URL;
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Hugging Face Provider",
  description: "Bundled Hugging Face provider plugin",
  manifest,
  provider: {
    label: "Hugging Face",
    docsPath: "/providers/huggingface",
    envVars: ["HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"],
    manifestAuth: {
      defaultModel: HUGGINGFACE_DEFAULT_MODEL_REF,
      applyConfig: applyHuggingfaceConnectionConfig,
    },
    resolveDynamicModel: ({ provider, modelId, modelRegistry, providerConfig }) => {
      // Router policies select a serving provider for the same model. Never normalize the wire ID.
      const baseId = /^([^:]+):(?:fastest|cheapest)$/.exec(modelId)?.[1];
      if (
        !baseId ||
        provider !== PROVIDER_ID ||
        (providerConfig?.baseUrl !== undefined && !isRouter(providerConfig.baseUrl)) ||
        (providerConfig?.api !== undefined && providerConfig.api !== "openai-completions")
      ) {
        return undefined;
      }
      const exact = modelRegistry.find(provider, modelId);
      if (exact) {
        return undefined;
      }
      const base = modelRegistry.find(provider, baseId);
      if (
        !base ||
        ("inference" in base && isRecord(base.inference) && base.inference.chat === false) ||
        base.api !== "openai-completions" ||
        !isRouter(base.baseUrl)
      ) {
        return undefined;
      }
      // The base row can have its own request headers and generation settings. Keep those scoped to it.
      return {
        id: modelId,
        name: modelId,
        provider,
        api: base.api,
        baseUrl: base.baseUrl,
        input: base.input,
        reasoning: base.reasoning,
        cost: base.cost,
        contextWindow: base.contextWindow,
        maxTokens: base.maxTokens,
        parameterCount: base.parameterCount,
        compat: base.compat,
        thinkingLevelMap: base.thinkingLevelMap,
      };
    },
    catalog: {
      run: async (ctx) => {
        const pluginConfig = ctx.config?.plugins?.entries?.[PROVIDER_ID]?.config as
          | {
              discovery?: {
                enabled?: boolean;
              };
            }
          | undefined;
        if (pluginConfig?.discovery?.enabled === false) {
          return null;
        }
        const { apiKey, discoveryApiKey, profileId } = ctx.resolveProviderApiKey(PROVIDER_ID);
        if (!apiKey) {
          return null;
        }
        const run = async () => ({
          provider: {
            ...(await buildHuggingfaceProvider(discoveryApiKey, { discoveryMode: "strict" })),
            apiKey,
          },
        });
        return discoveryApiKey
          ? await runLiveProviderCatalog({ providerId: PROVIDER_ID, profileId, run })
          : await run();
      },
      // Startup and unauthenticated catalog reads must not depend on live discovery.
      staticRun: async () => ({ provider: await buildHuggingfaceProvider() }),
    },
  },
});
