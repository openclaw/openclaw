import { getEmbeddingProvider } from "openclaw/plugin-sdk/embedding-providers";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { applyQianfanConfig, QIANFAN_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { QIANFAN_BASE_URL } from "./provider-catalog.js";

const PROVIDER_ID = "qianfan";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Qianfan Provider",
  description: "Bundled Qianfan provider plugin",
  manifest,
  provider: {
    label: "Qianfan",
    docsPath: "/providers/qianfan",
    manifestAuth: {
      defaultModel: QIANFAN_DEFAULT_MODEL_REF,
      applyConfig: applyQianfanConfig,
    },
    catalog: { liveModelDiscovery: true, discoveryMode: "strict" },
  },
  register(api) {
    api.registerEmbeddingProvider({
      id: PROVIDER_ID,
      transport: "remote",
      authProviderId: PROVIDER_ID,
      // Project through the same adapter as create. A second prefix can be part of the model ID.
      resolveIndexModel: (model, provider) =>
        getEmbeddingProvider("openai-compatible")?.resolveIndexModel?.(
          model,
          provider?.trim() || PROVIDER_ID,
        ) ?? model,
      async create(options) {
        const { resolveRemoteEmbeddingBearerClient } =
          await import("openclaw/plugin-sdk/memory-core-host-engine-embeddings");
        const adapter = getEmbeddingProvider("openai-compatible", options.config);
        if (!adapter) {
          throw new Error("The OpenAI-compatible embedding provider is unavailable.");
        }
        const client = await resolveRemoteEmbeddingBearerClient({
          provider: PROVIDER_ID,
          options,
          defaultBaseUrl: QIANFAN_BASE_URL,
        });
        const result = await adapter.create({
          ...options,
          provider: options.provider?.trim() || PROVIDER_ID,
          remote: { baseUrl: client.baseUrl, headers: client.headers },
        });
        if (result.provider) {
          result.provider.id = PROVIDER_ID;
          if (
            ["embedding-v1", "bge-large-zh", "bge-large-en"].includes(
              result.provider.model.toLowerCase(),
            )
          ) {
            result.provider.maxInputsPerRequest = 16;
          }
        }
        if (result.runtime) {
          result.runtime.id = PROVIDER_ID;
        }
        return result;
      },
    });
  },
});
