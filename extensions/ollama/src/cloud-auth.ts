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
  normalizeOllamaCloudModelId,
} from "./defaults.js";
import { readProviderBaseUrl } from "./provider-base-url.js";

const OLLAMA_CLOUD_DEFAULT_MODEL_REF = `${OLLAMA_CLOUD_PROVIDER_ID}/${OLLAMA_CLOUD_DEFAULT_MODELS[0].id}`;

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
    // Pick the first model OpenClaw's hosted catalog recommends that this key can use, so a
    // retirement needs a catalog update rather than a release.
    resolveDefaultModel: async ({ apiKey, config, signal }) => {
      const baseUrl = readProviderBaseUrl(
        findNormalizedProviderValue(config.models?.providers, OLLAMA_CLOUD_PROVIDER_ID),
      );
      if (baseUrl && !isHostedOllamaCloud(baseUrl)) {
        // A compatible server's key never goes to ollama.com. Without configured models, keep the
        // default earlier releases chose there; the server may still serve it.
        const modelId =
          readConfiguredProviderCatalogEntries({ config, providerId: OLLAMA_CLOUD_PROVIDER_ID })[0]
            ?.id ?? OLLAMA_CLOUD_RETIRED_MODELS[0].id;
        return `${OLLAMA_CLOUD_PROVIDER_ID}/${modelId}`;
      }
      if (config.models?.catalogRefresh?.enabled === false) {
        return OLLAMA_CLOUD_DEFAULT_MODEL_REF;
      }
      const recommended = await resolveRecommendedStarterModel({
        providerId: OLLAMA_CLOUD_PROVIDER_ID,
        config,
        endpoint: `${OLLAMA_CLOUD_BASE_URL}/v1/models`,
        apiKey,
        auditContext: "ollama-cloud-onboarding-model-discovery",
        ...(signal ? { signal } : {}),
      });
      const id =
        recommended &&
        normalizeOllamaCloudModelId(recommended.slice(OLLAMA_CLOUD_PROVIDER_ID.length + 1));
      return recommended &&
        id !== "mistral-large-3:675b" &&
        id !== "nemotron-3-nano:30b" &&
        !OLLAMA_CLOUD_RETIRED_MODELS.some((model) => model.id === id)
        ? recommended
        : OLLAMA_CLOUD_DEFAULT_MODEL_REF;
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
