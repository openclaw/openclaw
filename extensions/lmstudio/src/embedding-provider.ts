import { createAsyncLock } from "openclaw/plugin-sdk/async-lock-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import {
  createRemoteEmbeddingProvider,
  embeddingProviderOwnsDestination,
  resolveEmbeddingProviderSsrFPolicy,
  normalizeEmbeddingModelWithPrefixes,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderCreateOptions,
  type RemoteEmbeddingClient,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  MEMORY_SEARCH_DEADLINE_CONTROL,
  type MemorySearchDeadlineControl,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveMemorySecretInputString } from "openclaw/plugin-sdk/memory-core-host-secret";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { LMSTUDIO_DEFAULT_EMBEDDING_MODEL, LMSTUDIO_PROVIDER_ID } from "./defaults.js";
import {
  fetchLmstudioModels,
  prepareLmstudioModelForInference,
  type LmstudioPreparedModel,
} from "./models.fetch.js";
import {
  normalizeLmstudioConfiguredCatalogEntries,
  normalizeLmstudioProviderConfig,
  resolveLmstudioCanonicalModelKey,
  resolveLmstudioInferenceBase,
  resolveLmstudioServerBase,
} from "./models.js";
import { hasLmstudioAuthorizationHeader } from "./provider-auth.js";
import {
  buildLmstudioAuthHeaders,
  resolveLmstudioConfiguredApiKeyForProvider,
  resolveLmstudioRuntimeApiKey,
} from "./runtime.js";

const log = createSubsystemLogger("memory/embeddings");

type LmstudioEmbeddingClient = Omit<RemoteEmbeddingClient, "fetchImpl">;
type MemoryCoreAcquireLocalService = (
  target: {
    providerId: string;
    baseUrl: string;
    headers?: HeadersInit;
    /** Reports managed-companion readiness waits; request work stays outside. */
    onReadinessWait?: (waiting: boolean) => void;
  },
  signal?: AbortSignal | null,
) => Promise<{ release: () => void } | undefined>;
type LocalServiceAwareEmbeddingOptions = MemoryEmbeddingProviderCreateOptions & {
  acquireLocalService?: MemoryCoreAcquireLocalService;
};
export const DEFAULT_LMSTUDIO_EMBEDDING_MODEL = LMSTUDIO_DEFAULT_EMBEDDING_MODEL;

/** Normalizes LM Studio embedding model refs and accepts `lmstudio/` prefix. */
function normalizeLmstudioModel(model: string, providerId?: string): string {
  return normalizeEmbeddingModelWithPrefixes({
    model,
    defaultModel: DEFAULT_LMSTUDIO_EMBEDDING_MODEL,
    prefixes: [`${providerId?.trim() || LMSTUDIO_PROVIDER_ID}/`, `${LMSTUDIO_PROVIDER_ID}/`],
  });
}

/** Resolves API key (real or synthetic placeholder) from runtime/provider auth config. */
async function resolveLmstudioApiKey(
  options: MemoryEmbeddingProviderCreateOptions,
  providerId?: string,
): Promise<string | undefined> {
  const selectedProviderId = providerId?.trim();
  if (selectedProviderId && selectedProviderId !== LMSTUDIO_PROVIDER_ID) {
    return await resolveLmstudioConfiguredApiKeyForProvider({
      providerId: selectedProviderId,
      config: options.config,
      env: process.env,
    });
  }
  try {
    return await resolveLmstudioRuntimeApiKey({
      config: options.config,
      agentDir: options.agentDir,
    });
  } catch (error) {
    // Embeddings can target local LM Studio instances that do not require auth.
    if (/LM Studio API key is required/i.test(formatErrorMessage(error))) {
      return undefined;
    }
    throw error;
  }
}

function resolveEmbeddingPreloadContextLength(params: {
  model: string;
  models: unknown;
}): number | undefined {
  const configuredModel = normalizeLmstudioConfiguredCatalogEntries(params.models).find(
    (entry) => normalizeLmstudioModel(entry.id) === params.model,
  );
  return configuredModel?.contextTokens ?? configuredModel?.contextWindow;
}

function resolveConfiguredLmstudioProvider(options: MemoryEmbeddingProviderCreateOptions) {
  const providers = options.config.models?.providers;
  if (!providers) {
    return undefined;
  }
  const requestedId = options.provider?.trim() || LMSTUDIO_PROVIDER_ID;
  const providerId = providers[requestedId]
    ? requestedId
    : (findNormalizedProviderKey(providers, requestedId) ?? LMSTUDIO_PROVIDER_ID);
  const config = providers[providerId];
  return config ? { providerId, config } : undefined;
}

function resolveLmstudioLocalServiceBaseUrl(
  configuredBaseUrl: string | undefined,
  inferenceBaseUrl: string,
): string {
  const configured = configuredBaseUrl?.trim();
  if (!configured) {
    return inferenceBaseUrl;
  }
  const configuredPath = configured.replace(/[?#].*$/u, "").replace(/\/+$/u, "");
  const serverBaseUrl = resolveLmstudioServerBase(configured);
  return /\/api\/v1$/iu.test(configuredPath) ? `${serverBaseUrl}/api/v1` : `${serverBaseUrl}/v1`;
}

function resolveLmstudioEmbeddingBaseUrl(configuredBaseUrl?: string): string {
  const query = configuredBaseUrl?.match(/\?[^#]*/u)?.[0] ?? "";
  return `${resolveLmstudioInferenceBase(configuredBaseUrl)}${query}`;
}

async function resolveLmstudioEmbeddingModelKey(
  params: LmstudioEmbeddingClient & { apiKey?: string },
): Promise<string> {
  const discovered = await fetchLmstudioModels({
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    headers: params.headers,
    ssrfPolicy: params.ssrfPolicy,
  });
  if (!discovered.reachable || (discovered.status !== undefined && discovered.status >= 400)) {
    return params.model;
  }
  return resolveLmstudioCanonicalModelKey({
    modelKey: params.model,
    models: discovered.models,
  });
}

/** Creates the LM Studio embedding provider client and preloads the target model before return. */
export async function createLmstudioEmbeddingProvider(
  options: LocalServiceAwareEmbeddingOptions,
): Promise<{ provider: MemoryEmbeddingProvider; client: LmstudioEmbeddingClient }> {
  const resolvedProvider = resolveConfiguredLmstudioProvider(options);
  const providerConfig = resolvedProvider?.config;
  const providerBaseUrl = providerConfig?.baseUrl?.trim();
  const remoteBaseUrl = options.remote?.baseUrl?.trim();
  const remoteApiKey = resolveMemorySecretInputString({
    value: options.remote?.apiKey,
    path: "memory.search.remote.apiKey",
  });
  const configuredBaseUrl = remoteBaseUrl || providerBaseUrl || undefined;
  const baseUrl = resolveLmstudioEmbeddingBaseUrl(configuredBaseUrl);
  const providerOwnedBaseUrl = resolveLmstudioEmbeddingBaseUrl(providerBaseUrl);
  const providerOwnsDestination =
    !remoteBaseUrl ||
    embeddingProviderOwnsDestination({ baseUrl, providerBaseUrl: providerOwnedBaseUrl });
  const model = normalizeLmstudioModel(options.model, resolvedProvider?.providerId);
  const headerOverrides: Record<string, string> = {};
  for (const [path, source] of [
    [
      `models.providers.${resolvedProvider?.providerId ?? LMSTUDIO_PROVIDER_ID}.headers`,
      providerOwnsDestination ? providerConfig?.headers : undefined,
    ],
    ["memory.search.remote.headers", options.remote?.headers],
  ] as const) {
    for (const [name, value] of Object.entries(source ?? {})) {
      const header = resolveMemorySecretInputString({
        value: value ?? null,
        path: `${path}.${name}`,
      });
      if (header) {
        headerOverrides[name] = header;
      }
    }
  }
  const apiKey = hasLmstudioAuthorizationHeader(headerOverrides)
    ? undefined
    : remoteApiKey?.trim() ||
      (providerOwnsDestination
        ? await resolveLmstudioApiKey(options, resolvedProvider?.providerId)
        : undefined);
  const headers =
    buildLmstudioAuthHeaders({
      apiKey,
      json: true,
      headers: headerOverrides,
    }) ?? {};
  const request = normalizeLmstudioProviderConfig({
    baseUrl,
    models: [],
    request: providerConfig?.request,
  }).request;
  // An absent policy opts catalog requests out of LM Studio's guarded transport.
  const ssrfPolicy =
    resolveEmbeddingProviderSsrFPolicy({
      provider: resolvedProvider?.providerId ?? LMSTUDIO_PROVIDER_ID,
      api: providerConfig?.api ?? "openai-completions",
      baseUrl,
      allowPrivateNetwork: request?.allowPrivateNetwork,
    }) ?? {};
  const client: LmstudioEmbeddingClient = {
    baseUrl,
    model,
    headers,
    ssrfPolicy,
  };
  const requestedContextLength = resolveEmbeddingPreloadContextLength({
    model,
    models: providerConfig?.models,
  });
  const localServiceTarget =
    providerConfig?.localService && !remoteBaseUrl
      ? {
          providerId: resolvedProvider?.providerId ?? LMSTUDIO_PROVIDER_ID,
          baseUrl: resolveLmstudioLocalServiceBaseUrl(providerBaseUrl, baseUrl),
          headers,
        }
      : undefined;
  const acquireLocalService = options.acquireLocalService;
  const withLocalServiceLease = async <T>(
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
    deadlineControl?: MemorySearchDeadlineControl,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const lease =
      localServiceTarget && acquireLocalService
        ? await acquireLocalService(
            deadlineControl
              ? {
                  ...localServiceTarget,
                  // The managed service's own readyTimeoutMs covers a cold start; report
                  // the wait so the memory_search deadline does not consume its budget.
                  onReadinessWait: (waiting: boolean) =>
                    deadlineControl.report(waiting ? "pause" : "resume"),
                }
              : localServiceTarget,
            signal,
          )
        : undefined;
    try {
      signal?.throwIfAborted();
      return await action();
    } finally {
      lease?.release();
    }
  };

  const withPreloadLock = createAsyncLock();
  const preloadModel = async (
    signal?: AbortSignal,
    initializeIdentity = false,
  ): Promise<LmstudioPreparedModel | undefined> => {
    if (providerConfig?.params?.preload === false) {
      return undefined;
    }
    // Serialize discovery/load, keeping embedding requests themselves concurrent.
    let entered = false;
    const preparation = withPreloadLock(async () => {
      entered = true;
      signal?.throwIfAborted();
      try {
        const prepared = await prepareLmstudioModelForInference({
          baseUrl,
          apiKey,
          headers: headerOverrides,
          ssrfPolicy,
          modelKey: client.model,
          requestedContextLength,
          timeoutMs: 120_000,
          signal,
        });
        if (initializeIdentity) {
          client.model = prepared.modelKey;
        }
        return prepared;
      } catch (error) {
        signal?.throwIfAborted();
        // Cache identity is frozen at construction, including after a failed load.
        if (initializeIdentity && error instanceof Error && "resolvedModelKey" in error) {
          const resolvedModelKey = error.resolvedModelKey;
          if (typeof resolvedModelKey === "string" && resolvedModelKey.trim()) {
            client.model = resolvedModelKey.trim();
          }
        }
        const details = { baseUrl, model: client.model, error: formatErrorMessage(error) };
        if (initializeIdentity) {
          log.warn("lmstudio embeddings warmup failed; continuing without preload", details);
        } else {
          log.debug("lmstudio embeddings preload failed; continuing without preload", details);
        }
        return undefined;
      }
    });
    if (!signal) {
      return await preparation;
    }
    // A queued cancellation owns no load. Once entered, wait for transport cleanup
    // before the caller releases its service lease.
    return await new Promise<LmstudioPreparedModel | undefined>((resolve, reject) => {
      const onAbort = () => {
        if (!entered) {
          signal.removeEventListener("abort", onAbort);
          reject(toErrorObject(signal.reason, "LM Studio preload aborted"));
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void preparation.then(
        (prepared) => {
          signal.removeEventListener("abort", onAbort);
          resolve(prepared);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(toErrorObject(error, "LM Studio model preload failed"));
        },
      );
      if (signal.aborted) {
        onAbort();
      }
    });
  };

  let initialPreparation: LmstudioPreparedModel | undefined;
  // Resolve the canonical embedding/cache identity before returning the provider.
  if (providerConfig?.params?.preload !== false) {
    initialPreparation = await withLocalServiceLease(
      undefined,
      async () => await preloadModel(undefined, true),
    );
  } else if (model.includes("@")) {
    // Variant aliases are not accepted by LM Studio's inference routes. Resolve
    // only the stable wire/cache identity here; JIT still owns the actual load.
    try {
      await withLocalServiceLease(undefined, async () => {
        client.model = await resolveLmstudioEmbeddingModelKey({
          baseUrl,
          apiKey,
          headers: headerOverrides,
          ssrfPolicy,
          model,
        });
      });
    } catch (error) {
      log.debug("lmstudio embedding variant discovery failed; using requested model", {
        baseUrl,
        model,
        error: formatErrorMessage(error),
      });
    }
  }

  const remoteProvider = createRemoteEmbeddingProvider({
    id: LMSTUDIO_PROVIDER_ID,
    client,
    errorPrefix: "lmstudio embeddings failed",
  });
  const resolveRequestProvider = (prepared: LmstudioPreparedModel | undefined) =>
    prepared?.instanceId
      ? createRemoteEmbeddingProvider({
          id: LMSTUDIO_PROVIDER_ID,
          // Route only this operation to the prepared instance; cache identity stays canonical.
          client: { ...client, model: prepared.instanceId },
          errorPrefix: "lmstudio embeddings failed",
        })
      : remoteProvider;
  const embed: MemoryEmbeddingProvider["embed"] = async (input, callOptions) =>
    await withLocalServiceLease(
      callOptions?.signal,
      async () => {
        const prepared = await preloadModel(callOptions?.signal);
        callOptions?.signal?.throwIfAborted();
        return await resolveRequestProvider(prepared).embed(input, callOptions);
      },
      callOptions?.[MEMORY_SEARCH_DEADLINE_CONTROL],
    );
  const embedBatch: MemoryEmbeddingProvider["embedBatch"] = async (inputs, callOptions) => {
    if (inputs.length === 0) {
      return [];
    }
    if (callOptions?.inputType === "query") {
      // Promise.all rejects before sibling requests settle, so every query keeps its own lease.
      return await Promise.all(inputs.map((input) => embed(input, callOptions)));
    }
    return await withLocalServiceLease(
      callOptions?.signal,
      async () => {
        const prepared = await preloadModel(callOptions?.signal);
        callOptions?.signal?.throwIfAborted();
        return await resolveRequestProvider(prepared).embedBatch(inputs, callOptions);
      },
      callOptions?.[MEMORY_SEARCH_DEADLINE_CONTROL],
    );
  };
  const provider: MemoryEmbeddingProvider = {
    ...remoteProvider,
    // Leave space for framing so indexing does not silently truncate a chunk.
    maxInputTokens: initialPreparation
      ? Math.max(1, initialPreparation.contextLength - 4)
      : undefined,
    embed,
    embedBatch,
  };
  return {
    provider,
    client,
  };
}
