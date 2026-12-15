import { resolveRecommendedStarterModel } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import {
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_CLOUD_DEFAULT_MODELS,
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_DEFAULT_API_KEY,
} from "./defaults.js";

const OLLAMA_CLOUD_DEFAULT_MODEL_REF = `${OLLAMA_CLOUD_PROVIDER_ID}/${OLLAMA_CLOUD_DEFAULT_MODELS[0].id}`;
const OLLAMA_CLOUD_BUNDLED_MODEL_IDS: readonly string[] = manifest.modelCatalog.providers[
  "ollama-cloud"
].models.flatMap((model) => ("status" in model && model.status === "deprecated" ? [] : [model.id]));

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
    resolveDefaultModel: async ({ apiKey, config, signal }) =>
      (await resolveRecommendedStarterModel({
        providerId: OLLAMA_CLOUD_PROVIDER_ID,
        config,
        endpoint: `${OLLAMA_CLOUD_BASE_URL}/v1/models`,
        apiKey,
        auditContext: "ollama-cloud-onboarding-model-discovery",
        candidateModelIds: OLLAMA_CLOUD_BUNDLED_MODEL_IDS,
        ...(signal ? { signal } : {}),
      })) ?? OLLAMA_CLOUD_DEFAULT_MODEL_REF,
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
