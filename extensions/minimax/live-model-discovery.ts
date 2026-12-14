import {
  buildOpenAICompatibleLiveModels,
  type OpenAICompatibleModelDiscoveryOptions,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { DEEPSEEK_FLASH_THINKING_LEVELS } from "./provider-models.js";
import { DEEPSEEK_FLASH_MODEL_ID, isMinimaxLegacyThinkingModel } from "./thinking.js";

export function buildMinimaxModelDiscovery(
  { baseUrl, api }: Pick<ModelProviderConfig, "baseUrl" | "api">,
  authMode: "api_key" | "oauth" = "api_key",
): OpenAICompatibleModelDiscoveryOptions {
  const usesOpenAI = api === "openai-completions";
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
  return {
    endpointPath: usesOpenAI || basePath.endsWith("/v1") ? "models" : "v1/models",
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
          if (model.id === DEEPSEEK_FLASH_MODEL_ID) {
            model.compat = {
              ...model.compat,
              thinkingLevels: [...DEEPSEEK_FLASH_THINKING_LEVELS],
            };
          }
        }
      }
      return models;
    },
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
