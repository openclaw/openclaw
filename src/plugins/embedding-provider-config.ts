import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeEmbeddingBaseUrl } from "../../packages/memory-host-sdk/src/host/embedding-destination.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export const OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID = "openai-compatible";
export const OPENAI_COMPATIBLE_MODEL_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
]);
export type ConfiguredOpenAICompatibleEmbeddingProvider = {
  providerId: string;
  config: ModelProviderConfig;
};

function isOpenAICompatibleProviderConfig(id: string, provider: ModelProviderConfig): boolean {
  return (
    normalizeProviderId(id) === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID ||
    OPENAI_COMPATIBLE_MODEL_APIS.has(normalizeProviderId(provider.api ?? "")) ||
    (!provider.api && typeof provider.baseUrl === "string" && provider.baseUrl.trim().length > 0)
  );
}

export function resolveConfiguredOpenAICompatibleProvider(params: {
  config: OpenClawConfig;
  provider?: string;
}): ConfiguredOpenAICompatibleEmbeddingProvider | undefined {
  const providers = params.config.models?.providers;
  if (!providers) {
    return undefined;
  }
  const providerId = params.provider?.trim() || OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID;
  const normalizedProviderId = normalizeProviderId(providerId);
  const direct = providers[providerId];
  if (direct && isOpenAICompatibleProviderConfig(providerId, direct)) {
    return { providerId, config: direct };
  }
  const normalizedEntry = Object.entries(providers).find(
    ([candidateId]) => normalizeProviderId(candidateId) === normalizedProviderId,
  );
  if (!normalizedEntry) {
    return undefined;
  }
  const [configuredProviderId, config] = normalizedEntry;
  return isOpenAICompatibleProviderConfig(configuredProviderId, config)
    ? { providerId: configuredProviderId, config }
    : undefined;
}

export function resolveOpenAICompatibleEmbeddingModelPrefixes(
  providerId: string | undefined,
): Set<string> {
  return new Set(
    [
      providerId?.trim(),
      normalizeProviderId(providerId ?? ""),
      OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID,
    ]
      .filter((prefix): prefix is string => Boolean(prefix))
      .map((prefix) => `${prefix}/`),
  );
}

export function stripOpenAICompatibleEmbeddingModelPrefix(
  model: string,
  providerId: string | undefined,
): string {
  for (const prefix of resolveOpenAICompatibleEmbeddingModelPrefixes(providerId)) {
    if (model.startsWith(prefix)) {
      return model.slice(prefix.length);
    }
  }
  return model;
}

export function normalizeConfiguredEmbeddingProviderBaseUrl(params: {
  config: OpenClawConfig;
  provider?: string;
}): OpenClawConfig {
  const resolved = resolveConfiguredOpenAICompatibleProvider(params);
  const rawBaseUrl = resolved?.config.baseUrl;
  if (!resolved || !rawBaseUrl?.trim()) {
    return params.config;
  }
  const baseUrl = normalizeEmbeddingBaseUrl(rawBaseUrl.trim());
  if (baseUrl === rawBaseUrl) {
    return params.config;
  }
  const providers = params.config.models?.providers;
  if (!providers) {
    return params.config;
  }
  return {
    ...params.config,
    models: {
      ...params.config.models,
      providers: {
        ...providers,
        [resolved.providerId]: {
          ...resolved.config,
          baseUrl,
        },
      },
    },
  };
}

export function resolveConfiguredGenericEmbeddingProviderId(
  providerId: string,
  cfg?: OpenClawConfig,
): string | undefined {
  const providers = cfg?.models?.providers;
  const providerConfig =
    providers?.[providerId] ?? findNormalizedProviderValue(providers, providerId);
  if (!providerConfig) {
    return undefined;
  }
  const api = providerConfig.api?.trim();
  const normalizedApi = api ? normalizeProviderId(api) : undefined;
  const resolvedProviderId = normalizedApi
    ? OPENAI_COMPATIBLE_MODEL_APIS.has(normalizedApi)
      ? OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID
      : normalizedApi
    : providerConfig.baseUrl?.trim()
      ? OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID
      : undefined;
  return resolvedProviderId && resolvedProviderId !== normalizeProviderId(providerId)
    ? resolvedProviderId
    : undefined;
}
