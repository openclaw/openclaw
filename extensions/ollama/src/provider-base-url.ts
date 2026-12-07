import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";

export function resolveOllamaBaseUrlForRun(params: {
  modelBaseUrl?: string;
  providerBaseUrl?: string;
}): string {
  return params.providerBaseUrl?.trim() || params.modelBaseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL;
}

/** A model's own authored URL routes that model; the provider URL only outranks inherited defaults. */
export function readProviderBaseUrlForModel(
  provider: Partial<ModelProviderConfig> | undefined,
  modelId: string,
  fallback?: string,
): string | undefined {
  const authored = provider?.models?.some((entry) => entry.id === modelId && entry.baseUrl?.trim());
  return authored ? undefined : (readProviderBaseUrl(provider) ?? fallback);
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
