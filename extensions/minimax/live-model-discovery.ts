import {
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
  type OpenAICompatibleModelDiscoveryOptions,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { DEEPSEEK_FLASH_THINKING_LEVELS, MINIMAX_TEXT_MODEL_CATALOG } from "./provider-models.js";
import {
  DEEPSEEK_FLASH_MODEL_ID,
  isMinimaxLegacyThinkingModel,
  MINIMAX_M4_MODEL_ID,
} from "./thinking.js";

// Pagination may repeat an id. A sparse or more permissive duplicate is not an
// account upgrade: intersect only accepted rows, using the SDK's admission rules.
// The SDK already chose between chat and non-chat rows, so an embedding that
// shares the id does not limit the chat model.
function restrictM4AccountModel(
  model: ModelDefinitionConfig,
  rows: readonly unknown[],
  fallback: ModelProviderConfig,
) {
  const spec = MINIMAX_TEXT_MODEL_CATALOG[MINIMAX_M4_MODEL_ID];
  const matches = rows.filter(
    (row) =>
      readLiveModelCatalogStringField(row, ["id", "model", "model_name", "modelName"]) === model.id,
  );
  let contextWindow: number = spec.contextWindow;
  let maxTokens: number = spec.maxTokens;
  let inputLimit: number | undefined;
  for (const row of matches) {
    const accepted =
      matches.length === 1
        ? model
        : buildOpenAICompatibleLiveModels([row], fallback, undefined, undefined, "account")[0];
    if (!accepted || (accepted.inference?.chat === false && model.inference?.chat !== false)) {
      continue;
    }
    contextWindow = Math.min(contextWindow, accepted.contextWindow ?? contextWindow);
    maxTokens = Math.min(maxTokens, accepted.maxTokens);
    const listedInput = readLiveModelCatalogPositiveSafeIntegerField(row, [
      "max_input_tokens",
      "maxInputTokens",
    ]);
    if (listedInput !== undefined) {
      inputLimit = Math.min(inputLimit ?? listedInput, listedInput);
    }
    model.reasoning &&= accepted.reasoning;
    if (!accepted.input.includes("image")) {
      model.input = ["text"];
    }
  }
  model.contextWindow = contextWindow;
  model.maxTokens = Math.min(maxTokens, contextWindow);
  if (inputLimit !== undefined && inputLimit < contextWindow) {
    model.contextTokens = inputLimit;
  }
  if (!model.reasoning) {
    model.compat = {
      ...model.compat,
      thinkingLevels: ["off"],
      supportedReasoningEfforts: [],
      defaultThinkingLevel: "off",
    };
  }
}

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
      const m4 = models.find((model) => model.id === MINIMAX_M4_MODEL_ID);
      if (m4) {
        restrictM4AccountModel(m4, rows, fallback);
      }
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
