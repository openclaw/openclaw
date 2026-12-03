import {
  buildOpenAICompatibleLiveModels,
  type OpenAICompatibleModelDiscoveryOptions,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { isMinimaxLegacyThinkingModel } from "./thinking.js";

export function buildMinimaxModelDiscovery(
  { baseUrl, api }: Pick<ModelProviderConfig, "baseUrl" | "api">,
  authMode: "api_key" | "oauth" = "api_key",
): OpenAICompatibleModelDiscoveryOptions {
  const usesOpenAI = api === "openai-completions";
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
  return {
    endpointPath: usesOpenAI || basePath.endsWith("/v1") ? "models" : "v1/models",
    // MiniMax still lists the M2 generation, but every request to it returns
    // 404 "no longer available" (verified live 2026-11-22).
    projectRows: (rows, fallback) => {
      const models = buildOpenAICompatibleLiveModels(
        rows,
        fallback,
        ({ id }) => !/^minimax-m2(?:[.-]|$)/iu.test(id),
        undefined,
        "account",
      );
      if (api === "anthropic-messages") {
        for (const model of models) {
          if (
            model.reasoning &&
            !isMinimaxLegacyThinkingModel(model.id) &&
            !model.compat?.defaultThinkingLevel
          ) {
            model.compat = {
              ...model.compat,
              defaultThinkingLevel: "adaptive",
              adaptiveThinking: true,
              thinkingLevelLabels: {
                ...model.compat?.thinkingLevelLabels,
                adaptive: "provider default",
              },
            };
          }
        }
      }
      return models;
    },
    // Anthropic API keys use X-Api-Key; OpenAI-compatible catalogs and portal
    // OAuth use Bearer authentication.
    buildRequestHeaders: ({ apiKey, discoveryApiKey }): HeadersInit => {
      const requestApiKey = discoveryApiKey ?? apiKey;
      if (!requestApiKey) {
        return {};
      }
      return usesOpenAI || authMode === "oauth"
        ? { Authorization: `Bearer ${requestApiKey}` }
        : { "X-Api-Key": requestApiKey };
    },
  };
}
