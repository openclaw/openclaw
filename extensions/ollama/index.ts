import { collectConfiguredModelRefValues } from "@openclaw/model-catalog-core/configured-model-refs";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { MemoryEmbeddingProviderAdapter } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { splitTrailingAuthProfile } from "openclaw/plugin-sdk/model-ref-parse";
import { asPositiveFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderAppGuidedSetupContext,
  type ProviderAuthContext,
  type ProviderAuthMethodNonInteractiveContext,
  type ProviderAuthResult,
  type ProviderAugmentModelCatalogContext,
  type ProviderCatalogContext,
  type ProviderPlugin,
  type ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth-markers";
import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { sanitizeConfiguredModelProviderRequest } from "openclaw/plugin-sdk/provider-http";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { buildOpenAICompatibleReplayPolicy } from "openclaw/plugin-sdk/provider-model-shared";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { coerceSecretRef } from "openclaw/plugin-sdk/secret-input";
import { ollamaProviderDiscovery } from "./provider-discovery.js";
import {
  normalizeResolvedModel,
  resolveThinkingProfile as resolveOllamaThinkingProfile,
} from "./provider-policy-api.js";
import { createOllamaCloudAuthMethod } from "./src/cloud-auth.js";
import {
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  isHostedOllamaCloud,
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_CLOUD_DEFAULT_MODELS,
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_CLOUD_RETIRED_MODELS,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_GLM52_CLOUD_MODEL_ID,
  resolveOllamaSetupDefaultBaseUrl,
} from "./src/defaults.js";
import {
  OLLAMA_DEFAULT_API_KEY,
  OLLAMA_PROVIDER_ID,
  getUnlistedOllamaConfiguredModelIds,
  isLocalOllamaBaseUrl,
  isOllamaApiKeyMarker,
  readOllamaStringValue,
  resolveOllamaDiscoveryResult,
  resolveOllamaRuntimeBaseUrl,
  shouldUseSyntheticOllamaAuth,
  type OllamaPluginConfig,
} from "./src/discovery-shared.js";
import { ollamaMediaUnderstandingProvider } from "./src/media-understanding-provider.js";
import { formatOllamaModelPullHint } from "./src/model-errors.js";
import { getOllamaLatestDedupeKey, normalizeOllamaWireModelId } from "./src/model-id.js";
import {
  createLazyOllamaNodeHostCommands,
  createLazyOllamaNodeInferenceTool,
  createOllamaNodeInvokePolicy,
} from "./src/node-inference-registration.js";
import { readProviderBaseUrl } from "./src/provider-base-url.js";
import {
  buildOllamaModelDefinition,
  buildOllamaProvider,
  buildDefaultOllamaCloudModelDefinition,
  capLocalOllamaModelContext,
  capLocalOllamaProviderContext,
  fetchOllamaModels,
  fetchLoadedOllamaModelNames,
  hasOllamaChatModelShowInfo,
  isOllamaCloudModel,
  ollamaRequestScope,
  queryOllamaModelShowInfo,
  resolveOllamaApiBase,
  toDynamicOllamaModel,
} from "./src/provider-models.js";
import { registerOllamaPullGatewayMethods } from "./src/pull-gateway.js";
import {
  buildAppGuidedOllamaModel,
  createOllamaModelLookup,
  findAvailableOllamaModelName,
  orderPreferredOllamaModelIds,
} from "./src/setup-model-selection.js";
import {
  createConfiguredOllamaCompatStreamWrapper,
  resolveConfiguredOllamaProviderConfig,
  resolveOllamaConfiguredNumCtx,
  resolveOllamaProviderBaseUrlForRun,
} from "./src/stream-compat.js";
import { OLLAMA_INCOMPLETE_STREAM_ERROR } from "./src/stream-contract.js";
import { createLazyConfiguredOllamaStreamFn } from "./src/stream-registration.js";
import { createOllamaUsageHooks } from "./src/usage-registration.js";
import { createLazyOllamaWebSearchProvider } from "./src/web-search-provider-registration.js";

const loadOllamaSetup = createLazyRuntimeModule(() => import("./src/setup.runtime.js"));
const resolveConfiguredSecretInputString = createLazyRuntimeMethod(
  createLazyRuntimeModule(() => import("openclaw/plugin-sdk/secret-input-runtime")),
  (runtime) => runtime.resolveConfiguredSecretInputString,
);
const loadOllamaMemoryEmbeddingProviderAdapter = createLazyRuntimeModule(
  async () =>
    (await import("./src/memory-embedding-adapter.js")).ollamaMemoryEmbeddingProviderAdapter,
);

const lazyOllamaMemoryEmbeddingProviderAdapter: MemoryEmbeddingProviderAdapter = {
  id: OLLAMA_PROVIDER_ID,
  defaultModel: DEFAULT_OLLAMA_EMBEDDING_MODEL,
  transport: "remote",
  authProviderId: OLLAMA_PROVIDER_ID,
  resolveIndexModel: normalizeOllamaWireModelId,
  create: async (options) =>
    await (await loadOllamaMemoryEmbeddingProviderAdapter()).create(options),
};

async function checkWsl2CrashLoopRiskLazily(api: OpenClawPluginApi): Promise<void> {
  try {
    const { isWSL2Sync } = await import("openclaw/plugin-sdk/runtime-env");
    if (!isWSL2Sync()) {
      return;
    }
    const { checkWsl2CrashLoopRisk } = await import("./src/wsl2-crash-loop-check.js");
    await checkWsl2CrashLoopRisk(api.logger, api.config);
  } catch {}
}

function matchesOllamaContextOverflowError(errorMessage: string): boolean {
  return (
    /\bollama\b.*(?:context length|too many tokens|context window)/i.test(errorMessage) ||
    /\btruncating input\b.*\btoo long\b/i.test(errorMessage)
  );
}

const OLLAMA_CONFIGURED_SHOW_CONCURRENCY = 4;
const OLLAMA_CONFIGURED_SHOW_MAX_MODELS = 8;

async function buildLocalOllamaProvider(
  configuredBaseUrl?: string,
  opts?: Parameters<typeof buildOllamaProvider>[1],
): Promise<ModelProviderConfig> {
  return capLocalOllamaProviderContext(await buildOllamaProvider(configuredBaseUrl, opts));
}

async function resolveAppGuidedOllamaConnection(ctx: ProviderAppGuidedSetupContext) {
  const pluginConfig = resolvePluginConfigObject(ctx.config, OLLAMA_PROVIDER_ID) as
    | OllamaPluginConfig
    | undefined;
  if (pluginConfig?.discovery?.enabled === false) {
    return null;
  }
  const existing = resolveConfiguredOllamaProviderConfig({
    config: ctx.config,
    providerId: OLLAMA_PROVIDER_ID,
  });
  const accessValue = await resolveAppGuidedOllamaApiKey(ctx, existing);
  const discoveryAccess = accessValue ? { apiKey: accessValue } : {};
  return {
    existing,
    accessValue,
    discoveryAccess,
    baseUrl: resolveOllamaApiBase(
      readProviderBaseUrl(existing) ?? resolveOllamaSetupDefaultBaseUrl(ctx.env),
    ),
  };
}

async function detectAppGuidedOllamaAvailability(
  ctx: ProviderAppGuidedSetupContext,
): Promise<boolean> {
  const connection = await resolveAppGuidedOllamaConnection(ctx);
  if (!connection) {
    return false;
  }
  const result = await fetchOllamaModels(connection.baseUrl, {
    ...connection.discoveryAccess,
    config: ctx.config,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  return result.reachable;
}

async function discoverAppGuidedOllamaModel(
  ctx: ProviderAppGuidedSetupContext,
  options?: { modelRef?: string },
) {
  const connection = await resolveAppGuidedOllamaConnection(ctx);
  if (!connection) {
    return null;
  }
  const requestedPrefix = `${OLLAMA_PROVIDER_ID}/`;
  const requestedModelId = options?.modelRef?.startsWith(requestedPrefix)
    ? options.modelRef.slice(requestedPrefix.length)
    : undefined;
  if (options?.modelRef && !requestedModelId) {
    return null;
  }
  const configuredModels = connection.existing?.models ?? [];
  const configuredModel = createOllamaModelLookup(configuredModels, connection.baseUrl);
  const requestedConfiguredModel = requestedModelId ? configuredModel(requestedModelId) : undefined;
  const requestOptions = {
    ...connection.discoveryAccess,
    config: ctx.config,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
  let availableModelNames: string[];
  if (requestedModelId) {
    if (!requestedConfiguredModel && !isOllamaCloudModel(requestedModelId)) {
      const loaded = await fetchLoadedOllamaModelNames(connection.baseUrl, requestOptions);
      if (
        !loaded.reachable ||
        findAvailableOllamaModelName(requestedModelId, loaded.models) === undefined
      ) {
        return null;
      }
    }
    availableModelNames = [requestedModelId];
  } else {
    const loaded = await fetchLoadedOllamaModelNames(connection.baseUrl, requestOptions);
    if (!loaded.reachable || loaded.models.length === 0) {
      return null;
    }
    availableModelNames = loaded.models;
  }
  const { models: installedModels } = await fetchOllamaModels(connection.baseUrl, requestOptions);
  const candidateIds = installedModels
    .filter((candidate) => findAvailableOllamaModelName(candidate.name, availableModelNames))
    .map((candidate) => candidate.name);
  const configuredCloudModel =
    requestedConfiguredModel && isOllamaCloudModel(requestedConfiguredModel.id)
      ? requestedConfiguredModel
      : undefined;
  if (configuredCloudModel && !candidateIds.includes(configuredCloudModel.id)) {
    candidateIds.push(configuredCloudModel.id);
  }
  let model: ModelDefinitionConfig | undefined;
  for (const candidateId of orderPreferredOllamaModelIds(candidateIds)) {
    const showInfo = await queryOllamaModelShowInfo(
      connection.baseUrl,
      candidateId,
      requestOptions,
    );
    model = buildAppGuidedOllamaModel({
      baseUrl: connection.baseUrl,
      model: installedModels.find((candidate) => candidate.name === candidateId) ?? {
        name: candidateId,
      },
      showInfo,
      configuredCloudModel,
      configuredModel: configuredModel(candidateId),
      providerApi: connection.existing?.api,
      providerMaxTokens: connection.existing?.maxTokens,
    });
    if (model) {
      break;
    }
  }
  if (!model) {
    return null;
  }
  const preparedProvider: ModelProviderConfig = {
    baseUrl: connection.baseUrl,
    api: "ollama",
    models: configuredModels.some((candidate) => candidate.id === model.id)
      ? configuredModels.map((candidate) => (candidate.id === model.id ? model : candidate))
      : [...configuredModels, model],
  };
  const ownerValue =
    connection.existing?.apiKey ??
    (connection.accessValue ? "OLLAMA_API_KEY" : OLLAMA_DEFAULT_API_KEY);
  return {
    existing: connection.existing,
    provider: preparedProvider,
    model,
    ownerValue,
  };
}

function hasOllamaDiscoverySignal(providerConfig: ModelProviderConfig | undefined): boolean {
  return (
    Boolean(process.env.OLLAMA_API_KEY?.trim()) ||
    shouldUseSyntheticOllamaAuth(providerConfig) ||
    Boolean(providerConfig?.apiKey)
  );
}

function needsOllamaCatalogMetadata(entry: ProviderAugmentModelCatalogContext["entries"][number]) {
  const hasContextLimit = entry.contextWindow !== undefined || entry.contextTokens !== undefined;
  return (
    !hasContextLimit ||
    entry.reasoning === undefined ||
    entry.input === undefined ||
    entry.compat === undefined ||
    entry.parameterCount === undefined
  );
}

function readConcreteOllamaApiKey(value: unknown): string | undefined {
  if (coerceSecretRef(value)) {
    return undefined;
  }
  const apiKey = readOllamaStringValue(value);
  return apiKey && !isNonSecretApiKeyMarker(apiKey) ? apiKey : undefined;
}

async function resolveAppGuidedOllamaApiKey(
  ctx: ProviderAppGuidedSetupContext,
  provider: ModelProviderConfig | undefined,
): Promise<string | undefined> {
  const input = provider?.apiKey;
  if (input === undefined || input === null) {
    const configuredBaseUrl = readProviderBaseUrl(provider);
    if (!configuredBaseUrl || isLocalOllamaBaseUrl(configuredBaseUrl)) {
      return undefined;
    }
    return readConcreteOllamaApiKey(ctx.env.OLLAMA_API_KEY);
  }
  const resolved = await resolveConfiguredSecretInputString({
    config: ctx.config,
    env: ctx.env,
    value: input,
    path: `models.providers.${OLLAMA_PROVIDER_ID}.apiKey`,
    unresolvedReasonStyle: "detailed",
  });
  if (resolved.unresolvedRefReason) {
    return undefined;
  }
  const value = readOllamaStringValue(resolved.value);
  return value === "OLLAMA_API_KEY"
    ? readConcreteOllamaApiKey(ctx.env.OLLAMA_API_KEY)
    : readConcreteOllamaApiKey(value);
}

function readEnvBackedOllamaApiKey(value: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const ref = coerceSecretRef(value);
  if (ref?.source === "env") {
    return readConcreteOllamaApiKey(env[ref.id.trim()]);
  }
  return undefined;
}

function buildStaticOllamaCloudProvider(): ModelProviderConfig {
  return {
    baseUrl: OLLAMA_CLOUD_BASE_URL,
    api: "ollama",
    models: OLLAMA_CLOUD_DEFAULT_MODELS.map(buildDefaultOllamaCloudModelDefinition),
  };
}

function resolveBundledOllamaCloudModel(provider: string, modelId: string) {
  const bundled = [...OLLAMA_CLOUD_DEFAULT_MODELS, ...OLLAMA_CLOUD_RETIRED_MODELS].find(
    (entry) => entry.id === modelId,
  );
  return bundled
    ? toDynamicOllamaModel({
        provider,
        providerConfig: buildStaticOllamaCloudProvider(),
        model: buildDefaultOllamaCloudModelDefinition(bundled),
      })
    : undefined;
}

async function buildOllamaCloudProvider(
  apiKey?: string,
  config?: OpenClawConfig,
): Promise<ModelProviderConfig> {
  const discovered = await buildOllamaProvider(OLLAMA_CLOUD_BASE_URL, {
    config,
    ...(apiKey ? { apiKey } : {}),
    discoveryMode: "strict",
  });
  if (
    !discovered.models.length ||
    !apiKey ||
    discovered.models.some((model) => model.id === OLLAMA_GLM52_CLOUD_MODEL_ID)
  ) {
    return discovered;
  }
  const showInfo = await queryOllamaModelShowInfo(
    OLLAMA_CLOUD_BASE_URL,
    OLLAMA_GLM52_CLOUD_MODEL_ID,
    { apiKey, config },
  );
  if (!hasOllamaChatModelShowInfo(showInfo)) {
    return discovered;
  }
  const defaultModel = OLLAMA_CLOUD_DEFAULT_MODELS.find(
    (model) => model.id === OLLAMA_GLM52_CLOUD_MODEL_ID,
  );
  if (!defaultModel) {
    return discovered;
  }
  return {
    ...discovered,
    models: [
      ...discovered.models,
      buildOllamaModelDefinition(
        defaultModel.id,
        showInfo.contextWindow ?? defaultModel.contextWindow,
        showInfo.capabilities ?? [...defaultModel.capabilities],
        { ...showInfo, remote: true },
      ),
    ],
  };
}

function ollamaShowAuth(provider: ModelProviderConfig, apiKey?: string) {
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(provider.headers
      ? {
          headers: omitNullRequestHeaders(
            sanitizeConfiguredModelProviderRequest({ headers: provider.headers })?.headers,
          ),
        }
      : {}),
  };
}

async function resolveRequestedDynamicOllamaModel(params: {
  config?: OpenClawConfig;
  provider: string;
  providerConfig: ModelProviderConfig;
  modelId: string;
  showApiKey?: string;
  listedParameterCount?: number;
  excludedFromChat?: boolean;
  capContextTokens?: boolean;
}): Promise<ProviderRuntimeModel | undefined> {
  const showBaseUrl = readProviderBaseUrl(params.providerConfig) ?? OLLAMA_DEFAULT_BASE_URL;
  const showInfo = await queryOllamaModelShowInfo(showBaseUrl, params.modelId, {
    ...ollamaShowAuth(params.providerConfig, params.showApiKey),
    config: params.config,
  });
  // A count alone cannot reverse a task exclusion from the same server.
  // A fresh explicit completion capability can.
  if (
    !hasOllamaChatModelShowInfo(showInfo) ||
    (params.excludedFromChat && !showInfo.capabilities?.includes("completion"))
  ) {
    return undefined;
  }
  const definition = buildOllamaModelDefinition(
    params.modelId,
    showInfo.contextWindow,
    showInfo.capabilities,
    {
      ...showInfo,
      // A successful /show can omit size even when the server listed the
      // same model under its implicit :latest tag. Keep the requested wire ID.
      parameterCount: showInfo.parameterCount ?? params.listedParameterCount,
      remote: isHostedOllamaCloud(showBaseUrl),
    },
  );
  const model = params.capContextTokens
    ? capLocalOllamaModelContext(definition, showBaseUrl)
    : definition;
  return toDynamicOllamaModel({
    provider: params.provider,
    providerConfig: params.providerConfig,
    model,
  });
}

async function augmentConfiguredOllamaCatalogModels(params: {
  config?: OpenClawConfig;
  defaultBaseUrl: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  entries: ProviderAugmentModelCatalogContext["entries"];
  resolveProviderApiKey: ProviderAugmentModelCatalogContext["resolveProviderApiKey"];
  modelIdCatalog?: ProviderAugmentModelCatalogContext["modelIdCatalog"];
  capContextTokens?: boolean;
}): Promise<ProviderAugmentModelCatalogContext["entries"]> {
  const providerPrefix = `${params.provider.toLowerCase()}/`;
  const configuredProvider = resolveConfiguredOllamaProviderConfig({
    config: params.config,
    providerId: params.provider,
  });
  const baseUrl = readProviderBaseUrl(configuredProvider) ?? params.defaultBaseUrl;
  const apiBase = resolveOllamaApiBase(baseUrl);
  const matchesServer = (url?: string) => !url || resolveOllamaApiBase(url) === apiBase;
  const configuredModels = new Map(configuredProvider?.models?.map((model) => [model.id, model]));
  const ids = new Set<string>();
  for (const ref of collectConfiguredModelRefValues(params.config)) {
    if (typeof ref !== "string") {
      continue;
    }
    const trimmed = splitTrailingAuthProfile(ref).model;
    if (trimmed.toLowerCase().startsWith(providerPrefix)) {
      ids.add(trimmed.slice(providerPrefix.length).trim());
    }
  }
  type Entry = ProviderAugmentModelCatalogContext["entries"][number];
  // Refs come first but lack a route. Null marks a foreign-only ID. The first
  // incomplete row on this server wins the single probe, even after a complete variant.
  const catalog = new Map<string, Entry | null>();
  for (const entry of params.entries ?? []) {
    if (entry.provider.toLowerCase() !== params.provider.toLowerCase()) {
      continue;
    }
    const id = entry.id.trim();
    const previous = catalog.get(id);
    if (!matchesServer(entry.baseUrl)) {
      if (previous === undefined) {
        catalog.set(id, null);
      }
      continue;
    }
    const incomplete = needsOllamaCatalogMetadata(entry);
    if (!previous || (incomplete && !needsOllamaCatalogMetadata(previous))) {
      catalog.set(id, entry);
    }
    if (incomplete) {
      ids.add(id);
    }
  }
  const models = [...ids].flatMap((id) => {
    const configured = configuredModels.get(id);
    const entry = catalog.get(id);
    if (!id || id === "*" || entry === null || !matchesServer(configured?.baseUrl)) {
      return [];
    }
    return [
      {
        id,
        name: entry?.name?.trim() || undefined,
        api: entry?.api ?? configured?.api,
        baseUrl: entry?.baseUrl || configured?.baseUrl || baseUrl,
      },
    ];
  });
  if (models.length === 0) {
    return [];
  }
  const isLocalBaseUrl = isLocalOllamaBaseUrl(baseUrl);
  const env = params.env;
  const allowAmbientEnvFallback = !isLocalBaseUrl;
  const configuredApiKey = configuredProvider?.apiKey;
  const resolved = params.resolveProviderApiKey?.(params.provider);
  const showApiKey = (() => {
    const explicitEnvApiKey = readEnvBackedOllamaApiKey(configuredApiKey, env);
    if (explicitEnvApiKey) {
      return explicitEnvApiKey;
    }
    const explicitApiKey = readConcreteOllamaApiKey(configuredApiKey);
    if (explicitApiKey) {
      return explicitApiKey;
    }
    const resolvedApiKey = readOllamaStringValue(resolved?.apiKey);
    const canUseResolvedDiscovery =
      allowAmbientEnvFallback || !isOllamaApiKeyMarker(resolvedApiKey);
    const discoveryApiKey = readConcreteOllamaApiKey(resolved?.discoveryApiKey);
    if (discoveryApiKey && canUseResolvedDiscovery) {
      return discoveryApiKey;
    }
    const resolvedEnvApiKey = readEnvBackedOllamaApiKey(resolved?.apiKey, env);
    if (resolvedEnvApiKey && canUseResolvedDiscovery) {
      return resolvedEnvApiKey;
    }
    const apiKey = readConcreteOllamaApiKey(resolved?.apiKey);
    if (apiKey) {
      return apiKey;
    }
    return allowAmbientEnvFallback ? readConcreteOllamaApiKey(env.OLLAMA_API_KEY) : undefined;
  })();
  if (!isLocalBaseUrl && !showApiKey) {
    return [];
  }
  const providerConfig: ModelProviderConfig = {
    ...configuredProvider,
    models: configuredProvider?.models ?? [],
    baseUrl,
    api: configuredProvider?.api ?? "ollama",
  };
  const entries: ProviderAugmentModelCatalogContext["entries"] = [];
  const listing = params.modelIdCatalog;
  // Discovery and configured probes can use different credentials even on
  // the same server. Only reuse exclusions for the same request scope.
  const exclusions =
    listing?.chatExclusions &&
    listing.baseUrl === apiBase &&
    listing.chatExclusions.requestScope ===
      ollamaRequestScope(apiBase, ollamaShowAuth(providerConfig, showApiKey))
      ? new Set(listing.chatExclusions.modelIds)
      : undefined;
  const modelsToProbe = models.slice(0, OLLAMA_CONFIGURED_SHOW_MAX_MODELS);
  for (let index = 0; index < modelsToProbe.length; index += OLLAMA_CONFIGURED_SHOW_CONCURRENCY) {
    const batch = modelsToProbe.slice(index, index + OLLAMA_CONFIGURED_SHOW_CONCURRENCY);
    const rows = await Promise.all(
      batch.map(async (model) => {
        const listed =
          exclusions && listing
            ? listing.modelIds.includes(model.id)
              ? model.id
              : findAvailableOllamaModelName(model.id, listing.modelIds)
            : undefined;
        const requested = await resolveRequestedDynamicOllamaModel({
          config: params.config,
          provider: params.provider,
          providerConfig,
          modelId: model.id,
          showApiKey,
          excludedFromChat: listed !== undefined && exclusions?.has(listed),
          capContextTokens: params.capContextTokens,
        });
        return requested
          ? {
              id: requested.id,
              name: model.name ?? requested.name,
              provider: requested.provider,
              api: model.api ?? providerConfig.api,
              baseUrl: model.baseUrl,
              reasoning: requested.reasoning,
              input: requested.input,
              contextWindow: requested.contextWindow,
              contextTokens: requested.contextTokens,
              parameterCount: requested.parameterCount,
              thinkingLevelMap: requested.thinkingLevelMap,
              compat: requested.compat,
            }
          : undefined;
      }),
    );
    for (const row of rows) {
      if (row) {
        entries.push(row);
      }
    }
  }
  return entries;
}

const createOllamaSharedProviderHooks = (api: OpenClawPluginApi) =>
  ({
    ...buildProviderToolCompatFamilyHooks("llamacpp-gbnf"),
    supportsSystemPromptCacheBoundary: true,
    async resolveRequestOutputTokens(model, options) {
      if (model.api !== "ollama") {
        return undefined;
      }
      const { resolveOllamaModelOptions, resolveOllamaRequestFormat } =
        await import("./src/stream.runtime.js");
      const { num_predict, num_ctx } = resolveOllamaModelOptions(model, options.maxTokens);
      const { format, omitsResponseFormat } = resolveOllamaRequestFormat(
        model,
        Boolean(options.hasTools),
      );
      const maxTokens =
        typeof format === "object" && format !== null
          ? null
          : (asPositiveFiniteNumber(num_predict) ?? null);
      const contextWindow = asPositiveFiniteNumber(num_ctx);
      if (omitsResponseFormat) {
        return {
          maxTokens,
          contextWindow,
          omitsResponseFormat,
        };
      }
      return contextWindow === undefined ? maxTokens : { maxTokens, contextWindow };
    },
    createStreamFn: ({ config, model, provider }) => {
      if (model.api !== "ollama") {
        return undefined;
      }
      const { acquireLocalService } = api.runtime.llm;
      const configuredProviderId =
        findNormalizedProviderKey(config?.models?.providers, provider) ?? provider;
      const providerBaseUrl = resolveOllamaProviderBaseUrlForRun({
        config,
        providerId: configuredProviderId,
        modelId: model.id,
      });
      return createLazyConfiguredOllamaStreamFn({
        config,
        model,
        localService: { providerId: configuredProviderId, acquire: acquireLocalService },
        providerBaseUrl,
        allowCloudProviderHint: providerBaseUrl !== undefined,
      });
    },
    buildReplayPolicy: ({ modelApi }) =>
      modelApi === "ollama"
        ? {
            ...buildOpenAICompatibleReplayPolicy("openai-completions", {
              sanitizeToolCallIds: false,
              dropReasoningFromHistory: false,
            }),
            sanitizeToolCallIds: false,
          }
        : buildOpenAICompatibleReplayPolicy(modelApi),
    resolveReasoningOutputMode: () => "native",
    resolveThinkingProfile: resolveOllamaThinkingProfile,
    normalizeResolvedModel,
    wrapStreamFn: createConfiguredOllamaCompatStreamWrapper,
    matchesContextOverflowError: ({ errorMessage }) =>
      matchesOllamaContextOverflowError(errorMessage),
    classifyFailoverReason: ({ errorMessage }) =>
      errorMessage.trim() === OLLAMA_INCOMPLETE_STREAM_ERROR ? "server_error" : undefined,
    formatUserFacingError: ({ provider, modelId, status, errorMessage }) => {
      if (
        status !== 404 ||
        !modelId ||
        !/model.*not found/i.test(errorMessage) ||
        provider === OLLAMA_CLOUD_PROVIDER_ID ||
        isHostedOllamaCloud(
          readProviderBaseUrl(
            resolveConfiguredOllamaProviderConfig({
              config: api.config,
              providerId: provider ?? OLLAMA_PROVIDER_ID,
            }),
          ),
        )
      ) {
        return undefined;
      }
      return `Ollama model "${modelId}" was not found. ${formatOllamaModelPullHint(modelId)} Choose another model in the OpenClaw app instead.`;
    },
  }) satisfies Partial<ProviderPlugin>;

export default definePluginEntry({
  id: "ollama",
  name: "Ollama Provider",
  description: "Bundled Ollama provider plugin",
  register(api: OpenClawPluginApi) {
    const startupPluginConfig = (api.pluginConfig ?? {}) as OllamaPluginConfig;
    const providerHooks = createOllamaSharedProviderHooks(api);
    if (api.registrationMode === "full") {
      void checkWsl2CrashLoopRiskLazily(api);
    }
    api.registerEmbeddingProvider(lazyOllamaMemoryEmbeddingProviderAdapter);
    api.registerMediaUnderstandingProvider(ollamaMediaUnderstandingProvider);
    if (startupPluginConfig.nodeInference?.enabled !== false) {
      for (const command of createLazyOllamaNodeHostCommands(api.config)) {
        api.registerNodeHostCommand(command);
      }
    }
    api.registerNodeInvokePolicy(createOllamaNodeInvokePolicy());
    registerOllamaPullGatewayMethods(api);
    api.registerTool(createLazyOllamaNodeInferenceTool(api));
    const resolveCurrentPluginConfig = (config?: OpenClawConfig): OllamaPluginConfig => {
      const runtimePluginConfig = resolvePluginConfigObject(config, "ollama");
      if (runtimePluginConfig) {
        return runtimePluginConfig as OllamaPluginConfig;
      }
      return config ? {} : startupPluginConfig;
    };
    api.registerWebSearchProvider(createLazyOllamaWebSearchProvider());
    api.registerProvider({
      id: OLLAMA_CLOUD_PROVIDER_ID,
      label: "Ollama Cloud",
      docsPath: "/providers/ollama",
      envVars: ["OLLAMA_API_KEY"],
      auth: [createOllamaCloudAuthMethod()],
      catalog: {
        order: "simple",
        run: async (ctx: ProviderCatalogContext) => {
          if (ctx.providerIds && !ctx.providerIds.includes(OLLAMA_CLOUD_PROVIDER_ID)) {
            return null;
          }
          const resolvedAuth = ctx.resolveProviderApiKey(OLLAMA_CLOUD_PROVIDER_ID);
          const apiKey = resolvedAuth.apiKey ?? resolvedAuth.discoveryApiKey;
          const discoveryApiKey =
            resolvedAuth.discoveryApiKey ?? readConcreteOllamaApiKey(resolvedAuth.apiKey);
          if (!apiKey || !discoveryApiKey) {
            return null;
          }
          return await runLiveProviderCatalog({
            providerId: OLLAMA_CLOUD_PROVIDER_ID,
            profileId: resolvedAuth.profileId,
            run: async () => ({
              provider: {
                ...(await buildOllamaCloudProvider(discoveryApiKey, ctx.config)),
                apiKey,
              },
            }),
          });
        },
      },
      staticCatalog: {
        order: "simple",
        run: async () => ({
          provider: buildStaticOllamaCloudProvider(),
        }),
      },
      ...providerHooks,
      // Models Ollama Cloud serves beyond the bundled ones resolve before discovery has run.
      prepareDynamicModel: async ({ config, provider, modelId }) => {
        if (resolveBundledOllamaCloudModel(provider, modelId)) {
          return undefined;
        }
        const configured = resolveConfiguredOllamaProviderConfig({ config, providerId: provider });
        return await resolveRequestedDynamicOllamaModel({
          config,
          provider,
          modelId,
          providerConfig: {
            ...buildStaticOllamaCloudProvider(),
            baseUrl: readProviderBaseUrl(configured) ?? OLLAMA_CLOUD_BASE_URL,
            ...(configured?.headers ? { headers: configured.headers } : {}),
          },
        });
      },
      resolveDynamicModel: ({ provider, modelId }) =>
        resolveBundledOllamaCloudModel(provider, modelId),
      augmentModelCatalog: async (ctx) =>
        await augmentConfiguredOllamaCatalogModels({
          config: ctx.config,
          defaultBaseUrl: OLLAMA_CLOUD_BASE_URL,
          env: ctx.env,
          provider: OLLAMA_CLOUD_PROVIDER_ID,
          entries: ctx.entries,
          resolveProviderApiKey: ctx.resolveProviderApiKey,
        }),
      buildUnknownModelHint: ({ env }) =>
        readConcreteOllamaApiKey(env.OLLAMA_API_KEY)
          ? undefined
          : "Ollama Cloud requires an API key. If needed, set OLLAMA_API_KEY (not ollama-local). " +
            "Check IDs: `openclaw models list --refresh --provider ollama-cloud`.",
    });
    api.registerProvider({
      id: OLLAMA_PROVIDER_ID,
      label: "Ollama",
      docsPath: "/providers/ollama",
      envVars: ["OLLAMA_API_KEY"],
      ...createOllamaUsageHooks(),
      auth: [
        {
          id: "local",
          label: "Ollama",
          hint: "Connect to an Ollama server and select a cloud or local model",
          kind: "custom",
          appGuidedSetup: {
            detectAvailability: detectAppGuidedOllamaAvailability,
            detect: async (ctx) => {
              const discovered = await discoverAppGuidedOllamaModel(ctx);
              if (!discovered) {
                return null;
              }
              return {
                modelRef: `${OLLAMA_PROVIDER_ID}/${discovered.model.id}`,
                detail: `${discovered.model.id} at ${discovered.provider.baseUrl}`,
              };
            },
            prepare: async (ctx) => {
              const discovered = await discoverAppGuidedOllamaModel(ctx, {
                modelRef: ctx.modelRef,
              });
              const prefix = `${OLLAMA_PROVIDER_ID}/`;
              if (!discovered || !ctx.modelRef.startsWith(prefix)) {
                return null;
              }
              const modelId = ctx.modelRef.slice(prefix.length);
              if (modelId !== discovered.model.id) {
                return null;
              }
              return {
                profiles: [],
                defaultModel: ctx.modelRef,
                configPatch: {
                  models: {
                    mode: ctx.config.models?.mode ?? "merge",
                    providers: {
                      [OLLAMA_PROVIDER_ID]: {
                        ...discovered.existing,
                        ...discovered.provider,
                        ...(discovered.ownerValue ? { apiKey: discovered.ownerValue } : {}),
                        models: discovered.provider.models.map(
                          ({ parameterCount: _parameterCount, ...model }) => model,
                        ),
                      },
                    },
                  },
                },
              };
            },
          },
          run: async (ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
            const { promptAndConfigureOllama } = await loadOllamaSetup();
            const result = await promptAndConfigureOllama({
              cfg: ctx.config,
              env: ctx.env,
              prompter: ctx.prompter,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            });
            return {
              profiles: [],
              configPatch: result.config,
              ...(result.defaultModel ? { defaultModel: result.defaultModel } : {}),
            };
          },
          validateNonInteractive: async (ctx) =>
            await (await loadOllamaSetup()).validateOllamaNonInteractive(ctx),
          runNonInteractive: async (ctx: ProviderAuthMethodNonInteractiveContext) => {
            const { configureOllamaNonInteractive } = await loadOllamaSetup();
            return await configureOllamaNonInteractive({
              nextConfig: ctx.config,
              opts: {
                customBaseUrl: ctx.opts.customBaseUrl as string | undefined,
                customModelId: ctx.opts.customModelId as string | undefined,
                reset: ctx.opts.reset === true,
              },
              runtime: ctx.runtime,
            });
          },
        },
      ],
      catalog: {
        order: "late",
        getUnlistedConfiguredModelIds: getUnlistedOllamaConfiguredModelIds,
        run: async (ctx: ProviderCatalogContext) =>
          await resolveOllamaDiscoveryResult({
            ctx,
            pluginConfig: resolveCurrentPluginConfig(ctx.config),
            buildProvider: (baseUrl, opts) =>
              buildLocalOllamaProvider(baseUrl, { ...opts, config: ctx.config }),
          }),
      },
      wizard: {
        setup: {
          choiceId: "ollama",
          choiceLabel: "Ollama",
          choiceHint: "Connect to an Ollama server and select a cloud or local model",
          groupId: "ollama",
          groupLabel: "Ollama",
          groupHint: "Cloud and local open models",
          methodId: "local",
          modelSelection: {
            promptWhenAuthChoiceProvided: true,
            allowKeepCurrent: false,
          },
        },
        modelPicker: {
          label: "Ollama (custom)",
          hint: "Detect models from a local or remote Ollama instance",
          methodId: "local",
        },
      },
      onModelSelected: async (ctx) => {
        if (!ctx.model.startsWith("ollama/")) {
          return;
        }
        const { ensureOllamaModelPulled } = await loadOllamaSetup();
        await ensureOllamaModelPulled(ctx);
      },
      ...providerHooks,
      classifyFailoverReason: (error) =>
        error.errorType === "local_daemon_connection_refused" &&
        error.status === undefined &&
        error.code === "ECONNREFUSED"
          ? "route_unavailable"
          : providerHooks.classifyFailoverReason(error),
      augmentModelCatalog: async (ctx) =>
        await augmentConfiguredOllamaCatalogModels({
          config: ctx.config,
          defaultBaseUrl: OLLAMA_DEFAULT_BASE_URL,
          env: ctx.env,
          provider: OLLAMA_PROVIDER_ID,
          entries: ctx.entries,
          resolveProviderApiKey: ctx.resolveProviderApiKey,
          modelIdCatalog: ctx.modelIdCatalog,
          capContextTokens: true,
        }),
      resolveSyntheticAuth: ollamaProviderDiscovery.resolveSyntheticAuth,
      shouldDeferSyntheticProfileAuth: ({ resolvedApiKey }) =>
        resolvedApiKey?.trim() === OLLAMA_DEFAULT_API_KEY,
      preferRuntimeResolvedModel: (ctx) => {
        if (resolveCurrentPluginConfig(ctx.config).discovery?.enabled === false) {
          return false;
        }
        const provider = resolveConfiguredOllamaProviderConfig({
          config: ctx.config,
          providerId: ctx.provider,
        });
        const model = provider?.models?.find((entry) => entry.id === ctx.modelId);
        const baseUrl = readProviderBaseUrl(provider);
        return Boolean(
          model &&
          !isHostedOllamaCloud(baseUrl) &&
          !isOllamaCloudModel(model.id) &&
          (model.api ?? provider?.api ?? "ollama") === "ollama" &&
          (!model.baseUrl ||
            resolveOllamaApiBase(model.baseUrl) === resolveOllamaApiBase(baseUrl)) &&
          model.contextTokens === undefined &&
          resolveOllamaConfiguredNumCtx(model) === undefined,
        );
      },
      prepareDynamicModel: async (ctx) => {
        const providerConfig = resolveConfiguredOllamaProviderConfig({
          config: ctx.config,
          providerId: ctx.provider,
        });
        if (!hasOllamaDiscoverySignal(providerConfig)) {
          return undefined;
        }
        const baseUrl = readProviderBaseUrl(providerConfig);
        let discoveryApiKey: string | undefined;
        if (providerConfig?.apiKey !== undefined && providerConfig.apiKey !== null) {
          const resolved = await resolveConfiguredSecretInputString({
            config: ctx.config ?? {},
            env: process.env,
            value: providerConfig.apiKey,
            path: `models.providers[${JSON.stringify(ctx.provider)}].apiKey`,
            unresolvedReasonStyle: "detailed",
          });
          if (resolved.unresolvedRefReason) {
            return undefined;
          }
          const resolvedApiKey = readOllamaStringValue(resolved.value);
          const configuredSecretRef = coerceSecretRef(providerConfig.apiKey);
          discoveryApiKey = configuredSecretRef
            ? resolvedApiKey
            : resolvedApiKey === "OLLAMA_API_KEY"
              ? readConcreteOllamaApiKey(process.env.OLLAMA_API_KEY)
              : readConcreteOllamaApiKey(resolvedApiKey);
          if (configuredSecretRef && !discoveryApiKey) {
            return undefined;
          }
        } else if (!isLocalOllamaBaseUrl(baseUrl)) {
          discoveryApiKey = readConcreteOllamaApiKey(process.env.OLLAMA_API_KEY);
        }
        let listed = false;
        const provider = await buildLocalOllamaProvider(baseUrl, {
          config: ctx.config,
          quiet: true,
          // Select before probing and filtering. Otherwise a rejected task
          // looks unlisted and large catalogs can hide the requested model.
          selectModel(models) {
            const id = ctx.modelId;
            const key = getOllamaLatestDedupeKey(id);
            const match =
              models.find((model) => model.name === id) ??
              models.find((model) => getOllamaLatestDedupeKey(model.name) === key);
            listed = match !== undefined;
            return match;
          },
          ...(providerConfig?.headers
            ? {
                headers: omitNullRequestHeaders(
                  sanitizeConfiguredModelProviderRequest({ headers: providerConfig.headers })
                    ?.headers,
                ),
              }
            : {}),
          ...(discoveryApiKey ? { apiKey: discoveryApiKey } : {}),
        });
        const dynamicApi = providerConfig?.api ?? provider.api;
        const dynamicProvider = {
          ...provider,
          headers: providerConfig?.headers,
          baseUrl: resolveOllamaRuntimeBaseUrl({
            api: dynamicApi,
            configuredBaseUrl: baseUrl,
            discoveredBaseUrl: provider.baseUrl,
          }),
          api: dynamicApi,
        };
        const discoveredModel = createOllamaModelLookup(
          dynamicProvider.models ?? [],
          resolveOllamaApiBase(dynamicProvider.baseUrl),
        )(ctx.modelId);
        const configuredModel = providerConfig?.models?.find((model) => model.id === ctx.modelId);
        const configuredWindow = configuredModel?.contextWindow;
        const resolvedModel =
          discoveredModel?.id === ctx.modelId
            ? toDynamicOllamaModel({
                provider: ctx.provider,
                providerConfig: dynamicProvider,
                model: discoveredModel,
              })
            : await resolveRequestedDynamicOllamaModel({
                config: ctx.config,
                provider: ctx.provider,
                providerConfig: dynamicProvider,
                modelId: ctx.modelId,
                showApiKey: discoveryApiKey,
                listedParameterCount: discoveredModel?.parameterCount,
                excludedFromChat: listed && !discoveredModel,
                capContextTokens: true,
              });
        const preparedModel =
          resolvedModel?.contextTokens !== undefined && configuredWindow !== undefined
            ? {
                ...resolvedModel,
                contextTokens: Math.min(resolvedModel.contextTokens, configuredWindow),
              }
            : resolvedModel;
        return preparedModel?.api === "ollama" &&
          configuredModel?.thinkingLevelMap !== undefined &&
          (configuredModel.api ?? dynamicApi) === "ollama" &&
          (!configuredModel.baseUrl ||
            resolveOllamaApiBase(configuredModel.baseUrl) ===
              resolveOllamaApiBase(preparedModel.baseUrl))
          ? { ...preparedModel, thinkingLevelMap: configuredModel.thinkingLevelMap }
          : preparedModel;
      },
      buildUnknownModelHint: ({ config, provider, env }) => {
        const entry = resolveConfiguredOllamaProviderConfig({ config, providerId: provider });
        const local = isLocalOllamaBaseUrl(readProviderBaseUrl(entry));
        if (
          local
            ? env.OLLAMA_API_KEY?.trim() || shouldUseSyntheticOllamaAuth(entry)
            : readConcreteOllamaApiKey(env.OLLAMA_API_KEY)
        ) {
          return undefined;
        }
        return (
          "Check the model ID with `openclaw models list --refresh --provider ollama`. " +
          (local
            ? "If discovery is not configured, set the OLLAMA_API_KEY environment variable to ollama-local for a keyless server, both for this command and for the Gateway."
            : "If the server requires a key, check its configured credentials.")
        );
      },
    });
  },
});
