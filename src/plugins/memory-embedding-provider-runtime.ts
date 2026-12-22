import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getEmbeddingProvider, listEmbeddingProviders } from "./embedding-provider-runtime.js";
import { listRegisteredEmbeddingProviders } from "./embedding-providers.js";
import type {
  MemoryEmbeddingProviderAdapter,
  MemoryEmbeddingProviderCreateOptions,
} from "./registry-contribution-types.js";

export function listRegisteredMemoryEmbeddingProviderAdapters(): MemoryEmbeddingProviderAdapter[] {
  return listRegisteredEmbeddingProviders().map((entry) => entry.adapter);
}

export function listMemoryEmbeddingProviders(
  cfg?: OpenClawConfig,
): MemoryEmbeddingProviderAdapter[] {
  return listEmbeddingProviders(cfg);
}

export function getMemoryEmbeddingProvider(
  id: string,
  cfg?: OpenClawConfig,
): MemoryEmbeddingProviderAdapter | undefined {
  return getEmbeddingProvider(id, cfg);
}

export function prepareMemoryEmbeddingProvider(
  adapter: MemoryEmbeddingProviderAdapter,
  options: MemoryEmbeddingProviderCreateOptions & { provider: string },
) {
  const base = {
    ...options,
    fallback: "none",
    model: options.model.trim() || adapter.defaultModel || "",
  };
  const createOptions = { ...base, model: adapter.normalizeModel?.(base) ?? base.model };
  return {
    create: () => adapter.create(createOptions),
    resolveIndexIdentity() {
      const identity = adapter.resolveIndexIdentity?.(createOptions);
      const model =
        identity?.model ??
        adapter.resolveIndexModel?.(createOptions.model, options.provider) ??
        createOptions.model;
      return {
        provider: { id: adapter.id, model },
        cacheKeyData: identity?.cacheKeyData,
        aliases: identity?.aliases,
      };
    },
  };
}
