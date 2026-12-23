import {
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogBooleanField,
  readLiveModelCatalogPositiveSafeIntegerField,
  type OpenAICompatibleModelDiscoveryOptions,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { MINIMAX_API_BASE_URL, buildMinimaxApiModelDefinition } from "./model-definitions.js";
import { MINIMAX_TEXT_MODEL_ORDER } from "./provider-models.js";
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
      // Let the shared gate reject retired rows before indexing account metadata.
      // An empty template set prevents borrowing another model's capabilities.
      const accepted = new Map<string, Record<string, unknown>>();
      const models = buildOpenAICompatibleLiveModels(
        rows,
        { ...fallback, api: undefined, models: [] },
        ({ id, record }) => {
          if (/^minimax-m2(?:[.-]|$)/iu.test(id)) {
            return false;
          }
          accepted.set(id, record);
          return true;
        },
      );
      for (const [index, listed] of models.entries()) {
        const row = accepted.get(listed.id);
        if (!row || listed.inference?.chat === false) {
          continue;
        }
        const exact = fallback.models.find(({ id }) => id === listed.id);
        const caps = asOptionalRecord(row.capabilities);
        const fields = [
          row,
          asOptionalRecord(row.architecture),
          caps,
          asOptionalRecord(row.model_info),
        ];
        const modalities = fields.flatMap((field) => {
          const input = field?.input_modalities ?? field?.inputModalities ?? field?.input;
          return Array.isArray(input) ? input : [];
        });
        const image = readLiveModelCatalogBooleanField(caps?.image_input, "supported");
        const thinking = readLiveModelCatalogBooleanField(caps?.thinking, "supported");
        const explicit = readLiveModelCatalogBooleanField(row, [
          "reasoning",
          "supports_reasoning",
          "supportsReasoning",
          "thinking",
        ]);
        const limits = [...fields, row.top_provider];
        const contextWindow =
          exact &&
          !limits.some((field) =>
            readLiveModelCatalogPositiveSafeIntegerField(field, [
              "context_window",
              "contextWindow",
              "context_length",
              "contextLength",
              "context_size",
              "contextSize",
              "max_context_length",
              "maxModelLen",
              "max_model_len",
              "max_input_tokens",
              "maxInputTokens",
            ]),
          )
            ? (exact.contextWindow ?? listed.contextWindow)
            : listed.contextWindow;
        const maxTokens =
          exact &&
          !limits.some((field) =>
            readLiveModelCatalogPositiveSafeIntegerField(field, [
              "max_completion_tokens",
              "maxCompletionTokens",
              "max_output_tokens",
              "maxOutputTokens",
              "output_token_limit",
              "outputTokenLimit",
              "max_tokens",
              "maxTokens",
            ]),
          )
            ? exact.maxTokens
            : listed.maxTokens;
        const model = {
          ...exact,
          ...listed,
          cost: exact?.cost ?? listed.cost,
          contextWindow,
          maxTokens: contextWindow === undefined ? maxTokens : Math.min(maxTokens, contextWindow),
        };
        model.reasoning =
          thinking !== false &&
          (explicit ?? thinking ?? (listed.reasoning || exact?.reasoning === true));
        model.input =
          image === false
            ? ["text"]
            : modalities.length
              ? listed.input
              : image
                ? ["text", "image"]
                : (exact?.input ?? listed.input);
        models[index] = model;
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

export function resolveMinimaxCatalogBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = URL.parse(env.MINIMAX_API_HOST?.trim() ?? "");
  if (!url) {
    return MINIMAX_API_BASE_URL;
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  if (basePath.endsWith("/anthropic")) {
    return `${url.origin}${basePath}`;
  }
  return `${url.origin}/anthropic`;
}

export function buildMinimaxProvider(env?: NodeJS.ProcessEnv): ModelProviderConfig {
  return {
    baseUrl: resolveMinimaxCatalogBaseUrl(env),
    api: "anthropic-messages",
    authHeader: true,
    models: MINIMAX_TEXT_MODEL_ORDER.map(buildMinimaxApiModelDefinition),
  };
}
