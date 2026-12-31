import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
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

function isExactConfiguredOpenAICompatibleProvider(id: string, cfg?: OpenClawConfig): boolean {
  const config = cfg?.models?.providers?.[id.trim()];
  if (!config) {
    return false;
  }
  const api = config.api?.trim();
  return api
    ? OPENAI_COMPATIBLE_MODEL_APIS.has(normalizeProviderId(api))
    : Boolean(config.baseUrl?.trim());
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
  if (
    !lookupIds.includes(OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID) &&
    isExactConfiguredOpenAICompatibleProvider(id, cfg)
  ) {
    lookupIds.push(OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID);
  }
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

export function resolveCliEmbeddingProviderId(id: string, cfg?: OpenClawConfig): string {
  if (getEmbeddingProvider(id, cfg)) {
    return id;
  }
  const normalizedProviderId = normalizeProviderId(id);
  if (
    normalizedProviderId &&
    normalizedProviderId !== id &&
    getEmbeddingProvider(normalizedProviderId, cfg)
  ) {
    return normalizedProviderId;
  }
  return id;
}

export function getEmbeddingProviderForCli(
  id: string,
  cfg?: OpenClawConfig,
): EmbeddingProviderAdapter | undefined {
  return getEmbeddingProvider(resolveCliEmbeddingProviderId(id, cfg), cfg);
}
