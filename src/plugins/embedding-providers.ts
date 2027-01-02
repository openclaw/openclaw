import { CORE_EMBEDDING_PROVIDERS, getCoreEmbeddingProvider } from "./core-embedding-providers.js";
import type {
  EmbeddingProviderAdapter,
  RegisteredEmbeddingProvider,
} from "./embedding-provider-types.js";
import { wrapCurrentPluginInstance } from "./plugin-instance-scope.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  assertDirectPluginRegistrationReplacement,
  requireActivePluginRegistry,
  resolveDirectPluginRegistrationOwner,
} from "./runtime.js";

export type {
  EmbeddingProviderAdapter,
  RegisteredEmbeddingProvider,
} from "./embedding-provider-types.js";

function getEmbeddingProviders(): RegisteredEmbeddingProvider[] {
  return requireActivePluginRegistry().embeddingProviders.map((entry) => ({
    adapter: entry.provider,
    ownerPluginId: entry.pluginId || undefined,
  }));
}

export function registerEmbeddingProvider(
  adapter: EmbeddingProviderAdapter,
  options?: { ownerPluginId?: string },
): void {
  const coreEntry = getCoreEmbeddingProvider(adapter.id);
  if (coreEntry) {
    if (adapter !== coreEntry.adapter) {
      throw new Error(`embedding provider already registered: ${adapter.id} (owner: core)`);
    }
    const registry = requireActivePluginRegistry();
    registry.embeddingProviders = registry.embeddingProviders.filter(
      (entry) => entry.provider.id !== adapter.id,
    );
    return;
  }

  const registry = requireActivePluginRegistry();
  const pluginId = resolveDirectPluginRegistrationOwner(options?.ownerPluginId) ?? "";
  const existingIndex = registry.embeddingProviders.findIndex(
    (entry) => entry.provider.id === adapter.id,
  );
  if (existingIndex !== -1) {
    assertDirectPluginRegistrationReplacement(
      registry.embeddingProviders[existingIndex]?.pluginId || undefined,
      `embedding provider ${adapter.id}`,
    );
  }
  const entry = { pluginId, provider: wrapCurrentPluginInstance(adapter), source: "runtime" };
  if (existingIndex === -1) {
    registry.embeddingProviders.push(entry);
  } else {
    registry.embeddingProviders.splice(existingIndex, 1, entry);
  }
}

export function getRegisteredEmbeddingProvider(
  id: string,
): RegisteredEmbeddingProvider | undefined {
  return (
    getCoreEmbeddingProvider(id) ?? getEmbeddingProviders().find((entry) => entry.adapter.id === id)
  );
}
export function listRegisteredEmbeddingProviders(): RegisteredEmbeddingProvider[] {
  const merged = new Map<string, RegisteredEmbeddingProvider>(
    CORE_EMBEDDING_PROVIDERS.map((entry) => [entry.adapter.id, entry]),
  );
  for (const entry of getEmbeddingProviders()) {
    if (!merged.has(entry.adapter.id)) {
      merged.set(entry.adapter.id, entry);
    }
  }
  return Array.from(merged.values());
}

export function collectRegisteredEmbeddingProviderIds(
  registry: Partial<Pick<PluginRegistry, "embeddingProviders">>,
): Set<string> {
  const providers = [
    ...(registry.embeddingProviders ?? []).map((entry) => entry.provider),
    ...listRegisteredEmbeddingProviders().map((entry) => entry.adapter),
  ];
  return new Set(providers.flatMap(({ id, aliases }) => [id].concat(aliases ?? [])));
}

export function restoreRegisteredEmbeddingProviders(entries: RegisteredEmbeddingProvider[]): void {
  clearEmbeddingProviders();
  for (const entry of entries) {
    registerEmbeddingProvider(entry.adapter, {
      ownerPluginId: entry.ownerPluginId,
    });
  }
}

export function clearEmbeddingProviders(): void {
  requireActivePluginRegistry().embeddingProviders.length = 0;
}
