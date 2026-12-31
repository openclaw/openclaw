import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  getMemoryEmbeddingProvider,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderAdapter,
  type MemoryEmbeddingProviderCreateOptions,
  type MemoryEmbeddingProviderRuntime,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { normalizeProviderId } from "openclaw/plugin-sdk/provider-model-shared";
import { MemoryManagerReloadError } from "./lifecycle.js";
import {
  MISSING_LOCAL_MEMORY_EMBEDDING_PROVIDER_MESSAGE,
  LOCAL_MEMORY_EMBEDDING_PROVIDER_ID,
} from "./local-embedding-provider.js";
import type { MemoryManagerProviderFactory } from "./manager-registry.js";

export type EmbeddingProviderResult = {
  provider: MemoryEmbeddingProvider | null;
  requestedProvider: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  providerUnavailableReason?: string;
  runtime?: MemoryEmbeddingProviderRuntime;
};

type CreateEmbeddingProviderOptions = Omit<MemoryEmbeddingProviderCreateOptions, "dimensions"> & {
  provider: string;
  fallback: string;
  outputDimensionality?: number;
  createProvider?: MemoryManagerProviderFactory;
  signal?: AbortSignal;
};

const DEFAULT_MEMORY_EMBEDDING_PROVIDER = "openai";

function formatProviderError(adapter: MemoryEmbeddingProviderAdapter, err: unknown): string {
  return adapter.formatSetupError?.(err) ?? formatErrorMessage(err);
}

const OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID = "openai-compatible";

function isExactConfiguredOpenAICompatibleProvider(
  id: string,
  config: MemoryEmbeddingProviderCreateOptions["config"] | undefined,
): boolean {
  const providers = config?.models?.providers;
  const trimmed = id.trim();
  if (!providers || !Object.hasOwn(providers, trimmed)) {
    return false;
  }
  const provider = providers[trimmed];
  const api = provider.api?.trim();
  return api
    ? ["openai-completions", "openai-responses"].includes(normalizeProviderId(api))
    : Boolean(provider.baseUrl?.trim());
}

function getAdapter(
  id: string,
  config?: MemoryEmbeddingProviderCreateOptions["config"],
): MemoryEmbeddingProviderAdapter {
  const adapter =
    getMemoryEmbeddingProvider(id, config) ??
    (isExactConfiguredOpenAICompatibleProvider(id, config)
      ? getMemoryEmbeddingProvider(OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID, config)
      : undefined);
  if (adapter) {
    return adapter;
  }
  if (id === LOCAL_MEMORY_EMBEDDING_PROVIDER_ID) {
    throw new Error(MISSING_LOCAL_MEMORY_EMBEDDING_PROVIDER_MESSAGE);
  }
  throw new Error(`Unknown memory embedding provider: ${id}`);
}

function resolveAdapterCreateOptions(
  adapter: MemoryEmbeddingProviderAdapter,
  options: CreateEmbeddingProviderOptions,
): MemoryEmbeddingProviderCreateOptions {
  const {
    outputDimensionality,
    createProvider: _createProvider,
    signal: _signal,
    ...base
  } = options;
  const createOptions = {
    ...base,
    fallback: "none",
    model: options.model.trim() || adapter.defaultModel || "",
    ...(typeof outputDimensionality === "number" ? { dimensions: outputDimensionality } : {}),
  };
  return {
    ...createOptions,
    model: adapter.normalizeModel?.(createOptions) ?? createOptions.model,
  };
}

export function resolveEmbeddingProviderFallbackModel(
  providerId: string,
  fallbackSourceModel: string,
  config?: MemoryEmbeddingProviderCreateOptions["config"],
): string {
  const adapter = getMemoryEmbeddingProvider(providerId, config);
  return adapter?.defaultModel ?? fallbackSourceModel;
}

export function resolveEmbeddingProviderFallbackRemote(
  remote: MemoryEmbeddingProviderCreateOptions["remote"],
): MemoryEmbeddingProviderCreateOptions["remote"] {
  if (!remote) {
    return undefined;
  }
  const { baseUrl: _baseUrl, apiKey: _apiKey, headers: _headers, ...sharedRemote } = remote;
  return Object.keys(sharedRemote).length > 0 ? sharedRemote : undefined;
}

export function resolveEmbeddingProviderAdapterTransport(
  providerId: string,
  config?: MemoryEmbeddingProviderCreateOptions["config"],
): MemoryEmbeddingProviderAdapter["transport"] {
  try {
    return getAdapter(providerId, config).transport;
  } catch {
    return undefined;
  }
}

export function resolveEmbeddingProviderIndexIdentity(options: CreateEmbeddingProviderOptions) {
  const provider =
    options.provider.toLowerCase() === "auto"
      ? DEFAULT_MEMORY_EMBEDDING_PROVIDER
      : options.provider;
  try {
    const adapter = getAdapter(provider, options.config);
    const createOptions = resolveAdapterCreateOptions(adapter, { ...options, provider });
    const identity = adapter.resolveIndexIdentity?.(createOptions);
    // A routing prefix can also be a model namespace. Project it once for a
    // cold comparison only, leaving the original selection for create().
    const model =
      identity?.model ??
      adapter.resolveIndexModel?.(createOptions.model, provider) ??
      createOptions.model;
    return {
      provider: { id: adapter.id, model },
      cacheKeyData: identity?.cacheKeyData,
      aliases: identity?.aliases,
    };
  } catch {
    return undefined;
  }
}

async function createWithAdapter(
  adapter: MemoryEmbeddingProviderAdapter,
  options: CreateEmbeddingProviderOptions,
): Promise<EmbeddingProviderResult> {
  options.signal?.throwIfAborted();
  const createOptions = resolveAdapterCreateOptions(adapter, options);
  const create = () => adapter.create(createOptions);
  const result = await (options.createProvider
    ? options.createProvider(adapter, create)
    : create());
  return {
    provider: result.provider,
    requestedProvider: options.provider,
    runtime: result.runtime,
  };
}

export async function createEmbeddingProvider(
  options: CreateEmbeddingProviderOptions,
): Promise<EmbeddingProviderResult> {
  options.signal?.throwIfAborted();
  const provider =
    options.provider.toLowerCase() === "auto"
      ? DEFAULT_MEMORY_EMBEDDING_PROVIDER
      : options.provider;
  const primaryAdapter = getAdapter(provider, options.config);
  try {
    return await createWithAdapter(primaryAdapter, {
      ...options,
      provider,
    });
  } catch (primaryErr) {
    options.signal?.throwIfAborted();
    if (primaryErr instanceof MemoryManagerReloadError) {
      throw primaryErr;
    }
    let reason = formatProviderError(primaryAdapter, primaryErr);
    if (
      options.fallback &&
      options.fallback.toLowerCase() !== "none" &&
      options.fallback !== provider
    ) {
      options.signal?.throwIfAborted();
      const fallbackAdapter = getAdapter(options.fallback, options.config);
      try {
        const fallbackResult = await createWithAdapter(fallbackAdapter, {
          ...options,
          provider: options.fallback,
          model: resolveEmbeddingProviderFallbackModel(
            options.fallback,
            options.model,
            options.config,
          ),
          remote: resolveEmbeddingProviderFallbackRemote(options.remote),
        });
        return {
          ...fallbackResult,
          requestedProvider: provider,
          fallbackFrom: provider,
          fallbackReason: reason,
        };
      } catch (fallbackErr) {
        options.signal?.throwIfAborted();
        if (fallbackErr instanceof MemoryManagerReloadError) {
          throw fallbackErr;
        }
        const fallbackReason = formatProviderError(fallbackAdapter, fallbackErr);
        reason = `${reason}\n\nFallback to ${options.fallback} failed: ${fallbackReason}`;
      }
    }
    const wrapped = new Error(reason);
    wrapped.cause = primaryErr;
    throw wrapped;
  }
}
