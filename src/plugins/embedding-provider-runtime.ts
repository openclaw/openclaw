import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolvePluginCapabilityProvider,
  resolvePluginCapabilityProviders,
} from "./capability-provider-runtime.js";
import {
  OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID,
  OPENAI_COMPATIBLE_MODEL_APIS,
  resolveConfiguredGenericEmbeddingProviderId,
} from "./embedding-provider-config.js";
import {
  getRegisteredEmbeddingProvider,
  listRegisteredEmbeddingProviders,
  type EmbeddingProviderAdapter,
} from "./embedding-providers.js";

export function listEmbeddingProviders(cfg?: OpenClawConfig): EmbeddingProviderAdapter[] {
  const merged = new Map(
    listRegisteredEmbeddingProviders().map(({ adapter }) => [adapter.id, adapter]),
  );
  const capabilityAdapters = resolvePluginCapabilityProviders({
    key: "embeddingProviders",
    cfg,
  });
  for (const adapter of capabilityAdapters) {
    if (!merged.has(adapter.id)) {
      merged.set(adapter.id, adapter);
    }
  }
  return [...merged.values()];
}

function hasExactConfiguredProvider(id: string, cfg?: OpenClawConfig): boolean {
  const providers = cfg?.models?.providers;
  return providers !== undefined && Object.hasOwn(providers, id.trim());
}

function isExactConfiguredOpenAICompatibleProvider(id: string, cfg?: OpenClawConfig): boolean {
  const trimmed = id.trim();
  const config = hasExactConfiguredProvider(trimmed, cfg)
    ? cfg?.models?.providers?.[trimmed]
    : undefined;
  if (!config) {
    return false;
  }
  const api = config.api?.trim();
  return api
    ? OPENAI_COMPATIBLE_MODEL_APIS.has(normalizeProviderId(api))
    : Boolean(config.baseUrl?.trim());
}

function findEmbeddingProvider(
  lookupIds: readonly string[],
  cfg?: OpenClawConfig,
): EmbeddingProviderAdapter | undefined {
  for (const providerId of lookupIds) {
    const registered = getRegisteredEmbeddingProvider(providerId);
    if (registered) {
      return registered.adapter;
    }
    const provider = resolvePluginCapabilityProvider({
      key: "embeddingProviders",
      providerId,
      cfg,
    });
    if (provider) {
      return provider;
    }
  }
  return undefined;
}

export function getEmbeddingProvider(
  id: string,
  cfg?: OpenClawConfig,
): EmbeddingProviderAdapter | undefined {
  const lookupIds = [id];
  const configuredProviderId = resolveConfiguredGenericEmbeddingProviderId(id, cfg);
  if (configuredProviderId) {
    lookupIds.push(configuredProviderId);
  }
  return findEmbeddingProvider(lookupIds, cfg);
}

function isAutomaticEmbeddingProviderSelector(id: string): boolean {
  return id.trim().toLowerCase() === "auto";
}

function findConfiguredEmbeddingProviderKey(id: string, cfg?: OpenClawConfig): string | undefined {
  const providers = cfg?.models?.providers;
  if (!providers) {
    return undefined;
  }
  const trimmed = id.trim();
  return Object.hasOwn(providers, trimmed)
    ? trimmed
    : findNormalizedProviderKey(providers, trimmed);
}

export function resolveCliEmbeddingProviderId(id: string, cfg?: OpenClawConfig): string {
  const trimmed = id.trim();
  if (isAutomaticEmbeddingProviderSelector(trimmed)) {
    return trimmed;
  }
  if (hasExactConfiguredProvider(trimmed, cfg)) {
    return trimmed;
  }
  const configuredKey = findConfiguredEmbeddingProviderKey(trimmed, cfg);
  const adapter = getEmbeddingProvider(trimmed, cfg);
  if (adapter) {
    if (configuredKey && adapter.id !== OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID) {
      return configuredKey;
    }
    return trimmed;
  }
  if (configuredKey) {
    return configuredKey;
  }
  const normalizedProviderId = normalizeProviderId(trimmed);
  if (
    normalizedProviderId &&
    normalizedProviderId !== trimmed &&
    getEmbeddingProvider(normalizedProviderId, cfg)
  ) {
    return normalizedProviderId;
  }
  return trimmed;
}

export function resolveCliEmbeddingProviderRouteId(id: string, cfg?: OpenClawConfig): string {
  const trimmed = id.trim();
  if (isAutomaticEmbeddingProviderSelector(trimmed)) {
    return "provider:auto";
  }
  const configuredKey = findConfiguredEmbeddingProviderKey(trimmed, cfg);
  if (configuredKey) {
    return `config:${configuredKey}`;
  }
  return `provider:${normalizeProviderId(trimmed)}`;
}

export function getEmbeddingProviderForCli(
  id: string,
  cfg?: OpenClawConfig,
): EmbeddingProviderAdapter | undefined {
  if (isAutomaticEmbeddingProviderSelector(id)) {
    return undefined;
  }
  const resolvedId = resolveCliEmbeddingProviderId(id, cfg);
  const direct = getEmbeddingProvider(resolvedId, cfg);
  if (direct || !isExactConfiguredOpenAICompatibleProvider(resolvedId, cfg)) {
    return direct;
  }
  return findEmbeddingProvider([OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID], cfg);
}
