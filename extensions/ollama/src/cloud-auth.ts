import { findNormalizedProviderValue } from "openclaw/plugin-sdk/model-ref-parse";
import { resolveRecommendedStarterModel } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import {
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_CLOUD_DEFAULT_MODELS,
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_CLOUD_RETIRED_MODELS,
  OLLAMA_DEFAULT_API_KEY,
  isHostedOllamaCloud,
  isOllamaCloudOrigin,
} from "./defaults.js";
import { readProviderBaseUrl } from "./provider-base-url.js";

const OLLAMA_CLOUD_DEFAULT_MODEL_REF = `${OLLAMA_CLOUD_PROVIDER_ID}/${OLLAMA_CLOUD_DEFAULT_MODELS[0].id}`;
const OLLAMA_CLOUD_COMPATIBLE_STARTER_MODEL_REF = `${OLLAMA_CLOUD_PROVIDER_ID}/${OLLAMA_CLOUD_RETIRED_MODELS[0].id}`;
const OLLAMA_CLOUD_STARTER_MODEL_IDS = OLLAMA_CLOUD_DEFAULT_MODELS.map((model) => model.id);

function routesAwayFromOllamaCloud(baseUrl: string | undefined): boolean {
  const trimmed = baseUrl?.trim();
  return trimmed !== undefined && trimmed.length > 0 && !isOllamaCloudOrigin(trimmed);
}

export function createOllamaCloudAuthMethod() {
  return createProviderApiKeyAuthMethod({
    providerId: OLLAMA_CLOUD_PROVIDER_ID,
    methodId: "api-key",
    label: "Ollama Cloud API key",
    hint: "Hosted models via ollama.com",
    optionKey: "ollamaCloudApiKey",
    flagName: "--ollama-cloud-api-key",
    envVar: "OLLAMA_API_KEY",
    promptMessage: "Enter Ollama Cloud API key",
    validateApiKey: (apiKey) =>
      apiKey.trim() === OLLAMA_DEFAULT_API_KEY
        ? "Ollama Cloud requires a hosted API key from https://ollama.com/settings/keys; " +
          "ollama-local is only for local Ollama hosts."
        : undefined,
    defaultModel: OLLAMA_CLOUD_DEFAULT_MODEL_REF,
    resolveDefaultModel: async ({ apiKey, config, signal }) => {
      const provider = findNormalizedProviderValue(
        config.models?.providers,
        OLLAMA_CLOUD_PROVIDER_ID,
      );
      if (
        routesAwayFromOllamaCloud(readProviderBaseUrl(provider)) ||
        provider?.models?.some((model) => routesAwayFromOllamaCloud(model.baseUrl))
      ) {
        const configuredModelId = readConfiguredProviderCatalogEntries({
          config,
          providerId: OLLAMA_CLOUD_PROVIDER_ID,
        })[0]?.id;
        if (configuredModelId) {
          return `${OLLAMA_CLOUD_PROVIDER_ID}/${configuredModelId}`;
        }
        return isHostedOllamaCloud(readProviderBaseUrl(provider))
          ? OLLAMA_CLOUD_DEFAULT_MODEL_REF
          : OLLAMA_CLOUD_COMPATIBLE_STARTER_MODEL_REF;
      }
      return (
        (await resolveRecommendedStarterModel({
          providerId: OLLAMA_CLOUD_PROVIDER_ID,
          config,
          endpoint: `${OLLAMA_CLOUD_BASE_URL}/v1/models`,
          apiKey,
          auditContext: "ollama-cloud-onboarding-model-discovery",
          candidateModelIds: OLLAMA_CLOUD_STARTER_MODEL_IDS,
          ...(signal ? { signal } : {}),
        })) ?? OLLAMA_CLOUD_DEFAULT_MODEL_REF
      );
    },
    noteTitle: "Ollama Cloud",
    noteMessage: "Manage API keys at https://ollama.com/settings/keys",
    wizard: {
      choiceId: "ollama-cloud",
      choiceLabel: "Ollama Cloud",
      choiceHint: "Hosted models via ollama.com",
      groupId: "ollama",
      groupLabel: "Ollama",
      groupHint: "Cloud and local open models",
    },
  });
}
