import { findNormalizedProviderValue } from "openclaw/plugin-sdk/model-ref-parse";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import {
  normalizeProviderId,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_DEFAULT_BASE_URL,
} from "./defaults.js";

export function resolveOllamaBaseUrlForRun(params: {
  modelBaseUrl?: string;
  providerBaseUrl?: string;
}): string {
  return params.providerBaseUrl?.trim() || params.modelBaseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL;
}

export function resolveOllamaChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const normalizedBase = trimmed.replace(/\/v1$/i, "");
  return `${normalizedBase || OLLAMA_DEFAULT_BASE_URL}/api/chat`;
}

export function readProviderBaseUrl(
  provider: Partial<ModelProviderConfig> | undefined,
): string | undefined {
  if (!provider) {
    return undefined;
  }
  if (Object.hasOwn(provider, "baseUrl") && provider.baseUrl?.trim()) {
    return provider.baseUrl.trim();
  }
  const alternate = provider as Partial<ModelProviderConfig> & { baseURL?: unknown };
  if (
    Object.hasOwn(alternate, "baseURL") &&
    typeof alternate.baseURL === "string" &&
    alternate.baseURL.trim()
  ) {
    return alternate.baseURL.trim();
  }
  return undefined;
}

export function resolveConfiguredOllamaProviderConfig(params: {
  config?: OpenClawConfig;
  providerId?: string;
}) {
  const providerId = params.providerId?.trim();
  if (!providerId) {
    return undefined;
  }
  const providers = params.config?.models?.providers;
  return providers?.[providerId] ?? findNormalizedProviderValue(providers, providerId);
}

export function resolveOllamaProviderBaseUrlForRun(params: {
  config?: OpenClawConfig;
  providerId: string;
  modelId: string;
}): string | undefined {
  const provider = resolveConfiguredOllamaProviderConfig(params);
  const model = provider?.models?.find((entry) => entry.id === params.modelId);
  const providerBaseUrl =
    readProviderBaseUrl(provider) ??
    (normalizeProviderId(params.providerId) === OLLAMA_CLOUD_PROVIDER_ID
      ? OLLAMA_CLOUD_BASE_URL
      : undefined);
  // Authored overrides are already on the resolved model, unlike catalog defaults.
  if (
    model?.baseUrl?.trim() &&
    (!providerBaseUrl ||
      resolveOllamaChatUrl(model.baseUrl) !== resolveOllamaChatUrl(providerBaseUrl))
  ) {
    return undefined;
  }
  return providerBaseUrl;
}
