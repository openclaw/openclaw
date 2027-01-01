import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  EMBEDDING_DEADLINE_CONTROL,
  type EmbeddingDeadlineControl,
} from "openclaw/plugin-sdk/embedding-providers";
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
import { resolveMemorySecretInputString } from "openclaw/plugin-sdk/memory-core-host-secret";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { LMSTUDIO_DEFAULT_EMBEDDING_MODEL, LMSTUDIO_PROVIDER_ID } from "./defaults.js";
import {
  fetchLmstudioModels,
  LmstudioModelLoadError,
  prepareLmstudioModelForInference,
  type LmstudioPreparedModel,
} from "./models.fetch.js";
import {
  normalizeLmstudioProviderConfig,
  resolveLmstudioListedModel,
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
type EmbeddingPreloadResult = LmstudioPreparedModel | LmstudioModelLoadError | undefined;
export const DEFAULT_LMSTUDIO_EMBEDDING_MODEL = LMSTUDIO_DEFAULT_EMBEDDING_MODEL;

export function normalizeLmstudioModel(model: string, providerId?: string): string {
  return normalizeEmbeddingModelWithPrefixes({
    model,
    defaultModel: DEFAULT_LMSTUDIO_EMBEDDING_MODEL,
    prefixes: [`${providerId?.trim() || LMSTUDIO_PROVIDER_ID}/`, `${LMSTUDIO_PROVIDER_ID}/`],
  });
}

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
    if (/LM Studio API key is required/i.test(formatErrorMessage(error))) {
      return undefined;
    }
    throw error;
  }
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

export async function createLmstudioEmbeddingProvider(
  options: MemoryEmbeddingProviderCreateOptions,
): Promise<{
  provider: MemoryEmbeddingProvider;
  client: LmstudioEmbeddingClient;
  requestedInstanceId?: string;
}> {
  if (options.dimensions !== undefined) {
    log.warn(
      "memory.search.outputDimensionality is not supported by the lmstudio provider; using the model's native dimensions. Remove outputDimensionality to silence this warning.",
    );
  }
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
  const configuredModel = providerConfig?.models?.find(
    (entry) => normalizeLmstudioModel(entry.id) === model,
  );
  const requestedContextLength = configuredModel?.contextTokens ?? configuredModel?.contextWindow;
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
    deadlineControl?: EmbeddingDeadlineControl,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const lease =
      localServiceTarget && acquireLocalService
        ? await acquireLocalService(
            deadlineControl
              ? {
                  ...localServiceTarget,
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

  let maxInputTokens: number | undefined;
  let requestedInstanceId: string | undefined;
  const preloadPermits = createPermitPool(1);
  const preloadModel = async (
    signal?: AbortSignal,
    initializeIdentity = false,
  ): Promise<EmbeddingPreloadResult> => {
    if (providerConfig?.params?.preload === false) {
      return undefined;
    }
    const release = await preloadPermits.acquire({ signal });
    if (!release) {
      throw toErrorObject(signal?.reason, "LM Studio preload aborted");
    }
    try {
      signal?.throwIfAborted();
      try {
        const prepared = await prepareLmstudioModelForInference(
          {
            baseUrl,
            apiKey,
            headers: headerOverrides,
            ssrfPolicy,
            modelKey: client.model,
            // After warmup the embedding cache belongs to the canonical model.
            // A reused instance name must never redirect vectors to a different model.
            preferredInstanceId: model !== client.model ? model : undefined,
            requestedContextLength,
            config: options.config,
            signal,
          },
          "embedding",
        );
        if (initializeIdentity) {
          client.model = prepared.modelKey;
          maxInputTokens = Math.max(1, prepared.contextLength - 4);
        }
        return prepared;
      } catch (error) {
        signal?.throwIfAborted();
        const loadError = error instanceof LmstudioModelLoadError ? error : undefined;
        if (initializeIdentity && loadError) {
          client.model = loadError.resolvedModelKey;
        }
        const details = {
          baseUrl,
          model: client.model,
          requestedContextLength: loadError?.attemptedContextLength,
          error: formatErrorMessage(error),
        };
        if (initializeIdentity) {
          log.warn("lmstudio embeddings warmup failed; continuing without preload", details);
        } else {
          log.debug("lmstudio embeddings preload failed; continuing without preload", details);
        }
        return loadError;
      }
    } catch (error) {
      throw signal ? toErrorObject(error, "LM Studio model preload failed") : error;
    } finally {
      release();
    }
  };

  if (providerConfig?.params?.preload !== false) {
    const initial = await withLocalServiceLease(
      undefined,
      async () => await preloadModel(undefined, true),
    );
    requestedInstanceId = initial?.requestedInstanceId;
  } else if (!remoteBaseUrl || model.includes("@")) {
    // A native instance can have any name. List once without loading it.
    // Explicit remote endpoints may expose only embeddings, so keep
    // discovery there limited to the existing variant lookup.
    try {
      await withLocalServiceLease(undefined, async () => {
        const discovered = await fetchLmstudioModels({
          config: options.config,
          baseUrl,
          apiKey,
          headers: headerOverrides,
          ssrfPolicy,
        });
        if (
          !discovered.reachable ||
          discovered.invalidModelList ||
          (discovered.status !== undefined && discovered.status >= 400)
        ) {
          client.model = model;
        } else {
          const match = resolveLmstudioListedModel({
            modelKey: model,
            models: discovered.models,
            modelType: "embedding",
          });
          // Without preload we cannot revalidate a transient instance on each
          // call. Keep both the wire target and the embedding cache on its owner.
          client.model = match?.model.key?.trim() ?? model;
          requestedInstanceId = match?.instance?.id?.trim();
        }
      });
    } catch (error) {
      log.debug("lmstudio embedding model discovery failed; using requested model", {
        baseUrl,
        model,
        error: formatErrorMessage(error),
      });
    }
  }

  const createRequestProvider = (
    target: LmstudioEmbeddingClient,
    errorPrefix = "lmstudio embeddings failed",
  ) => createRemoteEmbeddingProvider({ id: LMSTUDIO_PROVIDER_ID, client: target, errorPrefix });
  const remoteProvider = createRequestProvider(client);
  const resolveRequestProvider = (prepared: EmbeddingPreloadResult) => {
    if (prepared instanceof LmstudioModelLoadError) {
      return createRequestProvider(
        client,
        `lmstudio embeddings failed (preload requested ${prepared.attemptedContextLength} context tokens)`,
      );
    }
    return prepared?.instanceId
      ? createRequestProvider({ ...client, model: prepared.instanceId })
      : remoteProvider;
  };
  const embed: MemoryEmbeddingProvider["embed"] = async (input, callOptions) =>
    await withLocalServiceLease(
      callOptions?.signal,
      async () => {
        const prepared = await preloadModel(callOptions?.signal);
        callOptions?.signal?.throwIfAborted();
        return await resolveRequestProvider(prepared).embed(input, callOptions);
      },
      callOptions?.[EMBEDDING_DEADLINE_CONTROL],
    );
  const embedBatch: MemoryEmbeddingProvider["embedBatch"] = async (inputs, callOptions) => {
    if (inputs.length === 0) {
      return [];
    }
    if (callOptions?.inputType === "query") {
      return await Promise.all(inputs.map((input) => embed(input, callOptions)));
    }
    return await withLocalServiceLease(
      callOptions?.signal,
      async () => {
        const prepared = await preloadModel(callOptions?.signal);
        callOptions?.signal?.throwIfAborted();
        return await resolveRequestProvider(prepared).embedBatch(inputs, callOptions);
      },
      callOptions?.[EMBEDDING_DEADLINE_CONTROL],
    );
  };
  const provider: MemoryEmbeddingProvider = {
    ...remoteProvider,
    maxInputTokens,
    embed,
    embedBatch,
  };
  return {
    provider,
    client,
    requestedInstanceId,
  };
}
