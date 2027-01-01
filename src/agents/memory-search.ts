import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isAzureOpenAICompatibleHost as azureOpenAICompatibleHost } from "../../packages/memory-host-sdk/src/host/azure-api-version-request.js";
import { resolveEmbeddingDestinationKey } from "../../packages/memory-host-sdk/src/host/embedding-destination.js";
import { resolveRemoteEmbeddingRequestDestination } from "../../packages/memory-host-sdk/src/host/embeddings-remote-client.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  normalizeConfiguredMemoryExtraPaths,
  resolveRememberAcrossConversations,
} from "../memory-host-sdk/host/config-utils.js";
import {
  isMemoryMultimodalEnabled,
  normalizeMemoryMultimodalSettings,
} from "../memory-host-sdk/multimodal.js";
import {
  OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID,
  resolveConfiguredOpenAICompatibleProvider,
  resolveOpenAICompatibleEmbeddingModelPrefixes,
  stripOpenAICompatibleEmbeddingModelPrefix,
} from "../plugins/embedding-provider-config.js";
import {
  getMemoryEmbeddingProvider,
  getMemoryEmbeddingProviderForCli,
} from "../plugins/memory-embedding-provider-runtime.js";
import { resolveOpenAICompatibleEmbeddingDestination } from "../plugins/openai-compatible-embedding-request.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../secrets/runtime-memory-secret-owner.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { clampNumber } from "../utils.js";
import { resolveAgentConfig } from "./agent-scope.js";

type MemorySearchSource = "memory" | "sessions";

const DEFAULT_SOURCES: MemorySearchSource[] = ["memory"];

function normalizeSources(
  sources: readonly MemorySearchSource[] | undefined,
  sessionMemoryEnabled: boolean,
): MemorySearchSource[] {
  const input = sources?.length ? sources : DEFAULT_SOURCES;
  const normalized = [
    ...new Set(
      input.filter(
        (source) => source === "memory" || (source === "sessions" && sessionMemoryEnabled),
      ),
    ),
  ];
  return normalized.length > 0 ? normalized : [...DEFAULT_SOURCES];
}

type ProducedMemorySearchConfig = NonNullable<ReturnType<typeof produceMemorySearchConfig>>;

export type ResolvedMemorySearchConfig = Omit<
  ProducedMemorySearchConfig,
  | "cache"
  | "documentInputType"
  | "inputFormat"
  | "inputType"
  | "local"
  | "outputDimensionality"
  | "queryInputType"
  | "queryInstruction"
  | "remote"
  | "store"
  | "sync"
> & {
  inputFormat?: { query: string; document: string };
  inputType?: string;
  queryInputType?: string;
  queryInstruction?: string;
  documentInputType?: string;
  outputDimensionality?: number;
  cache: Omit<ProducedMemorySearchConfig["cache"], "maxEntries"> & { maxEntries?: number };
  local: Omit<ProducedMemorySearchConfig["local"], "modelPath"> & {
    modelPath?: string;
    modelCacheDir?: string;
    contextSize?: number | "auto";
  };
  remote?: Omit<Partial<NonNullable<ProducedMemorySearchConfig["remote"]>>, "batch"> & {
    batch?: NonNullable<ProducedMemorySearchConfig["remote"]>["batch"];
    /** @deprecated Ignored; retained for SDK source compatibility until the next major. */
    nonBatchConcurrency?: number;
  };
  store: Omit<ProducedMemorySearchConfig["store"], "vector"> & {
    vector: Omit<ProducedMemorySearchConfig["store"]["vector"], "extensionPath"> & {
      extensionPath?: string;
    };
  };
  sync: Omit<ProducedMemorySearchConfig["sync"], "embeddingBatchTimeoutSeconds"> & {
    embeddingBatchTimeoutSeconds: number | undefined;
  };
};

export type ResolvedMemorySearchSyncConfig = ResolvedMemorySearchConfig["sync"];

const DEFAULT_MAX_RESULTS = 6;
const DEFAULT_MIN_SCORE = 0.35;
const DEFAULT_CACHE_ENABLED = true;
const DEFAULT_CACHE_MAX_ENTRIES = 50_000;
const DEFAULT_MEMORY_EMBEDDING_PROVIDER = "openai";
const DEFAULT_OPENAI_EMBEDDING_BASE_URL = "https://api.openai.com/v1";

export function resolveMemorySearchProviderId(provider?: string): string {
  const configured = provider?.trim();
  if (configured?.toLowerCase() === "none") {
    return "none";
  }
  return configured && configured.toLowerCase() !== "auto"
    ? configured
    : DEFAULT_MEMORY_EMBEDDING_PROVIDER;
}

export function isSameMemorySearchProvider(left?: string, right?: string): boolean {
  const canonical = (id?: string) => {
    const normalized = resolveMemorySearchProviderId(normalizeProviderId(id ?? ""));
    return normalized === "google" ? "gemini" : normalized;
  };
  return canonical(left) === canonical(right);
}

function isSameMemorySearchRoute(
  left: string | undefined,
  right: string | undefined,
  cfg: OpenClawConfig,
): boolean {
  if (!isSameMemorySearchProvider(left, right)) {
    return false;
  }
  const leftAdapter = resolveProviderOnlyEmbeddingAdapter(resolveMemorySearchProviderId(left), cfg);
  const rightAdapter = resolveProviderOnlyEmbeddingAdapter(
    resolveMemorySearchProviderId(right),
    cfg,
  );
  return !leftAdapter || !rightAdapter || leftAdapter.id === rightAdapter.id;
}

function getConfiguredMemoryEmbeddingProvider(providerId: string, cfg: OpenClawConfig) {
  if (normalizeProviderId(providerId) === "none") {
    return undefined;
  }
  return getMemoryEmbeddingProvider(providerId, cfg);
}

type MemoryEmbeddingProviderAdapter = NonNullable<ReturnType<typeof getMemoryEmbeddingProvider>>;

function resolveProviderOnlyEmbeddingAdapter(
  providerId: string,
  cfg: OpenClawConfig,
): MemoryEmbeddingProviderAdapter | undefined {
  if (normalizeProviderId(providerId) === "none") {
    return undefined;
  }
  return getMemoryEmbeddingProviderForCli(providerId, cfg);
}

function sameProviderRoute(left: string, right: string, cfg: OpenClawConfig): boolean {
  if (normalizeProviderId(left) === normalizeProviderId(right)) {
    const leftAdapter = resolveProviderOnlyEmbeddingAdapter(left, cfg);
    const rightAdapter = resolveProviderOnlyEmbeddingAdapter(right, cfg);
    if (leftAdapter && rightAdapter && leftAdapter.id !== rightAdapter.id) {
      return false;
    }
    return sameConfiguredProviderIdentity(left, right, cfg);
  }
  const leftAdapter = getConfiguredMemoryEmbeddingProvider(left, cfg);
  const rightAdapter = getConfiguredMemoryEmbeddingProvider(right, cfg);
  if (
    leftAdapter?.id === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID &&
    rightAdapter?.id === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID
  ) {
    return false;
  }
  return Boolean(leftAdapter && rightAdapter && leftAdapter.id === rightAdapter.id);
}

function sameConfiguredProviderIdentity(left: string, right: string, cfg: OpenClawConfig): boolean {
  if (normalizeProviderId(left) !== normalizeProviderId(right)) {
    return false;
  }
  const leftEntry = resolveConfiguredOpenAICompatibleProvider({ config: cfg, provider: left });
  const rightEntry = resolveConfiguredOpenAICompatibleProvider({ config: cfg, provider: right });
  if (leftEntry || rightEntry) {
    return (
      leftEntry !== undefined &&
      rightEntry !== undefined &&
      leftEntry.providerId === rightEntry.providerId
    );
  }
  return true;
}

function resolveConfiguredProviderBaseUrl(
  providerId: string,
  cfg: OpenClawConfig,
): string | undefined {
  const baseUrl = resolveConfiguredOpenAICompatibleProvider({
    config: cfg,
    provider: providerId,
  })?.config.baseUrl?.trim();
  return baseUrl || undefined;
}

function selectEmbeddingDestinationHeaders(
  headers: Record<string, unknown> | undefined,
  baseUrl: string,
): Record<string, unknown> | undefined {
  if (!headers) {
    return undefined;
  }
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (!azureOpenAICompatibleHost(hostname)) {
    return undefined;
  }
  const entries = Object.entries(headers).filter(
    ([name]) => name.trim().toLowerCase() === "api-version",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function resolveEmbeddingRouteDestination(params: {
  cfg: OpenClawConfig;
  providerId: string;
  baseUrl: string | undefined;
  adapterId: string | undefined;
  headers?: Record<string, unknown>;
}): string | undefined {
  const trimmed = normalizeOptionalString(params.baseUrl);
  if (!trimmed) {
    return undefined;
  }
  if (params.adapterId === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID) {
    const configured = resolveConfiguredOpenAICompatibleProvider({
      config: params.cfg,
      provider: params.providerId,
    });
    return resolveOpenAICompatibleEmbeddingDestination({
      baseUrl: trimmed,
      providerBaseUrl: configured?.config.baseUrl,
      providerHeaders: selectEmbeddingDestinationHeaders(configured?.config.headers, trimmed),
      remoteHeaders: selectEmbeddingDestinationHeaders(params.headers, trimmed),
    });
  }
  if (params.adapterId === DEFAULT_MEMORY_EMBEDDING_PROVIDER) {
    const providerConfig = params.cfg.models?.providers?.[params.providerId];
    return resolveRemoteEmbeddingRequestDestination({
      provider: params.providerId,
      providerConfig: providerConfig
        ? {
            ...providerConfig,
            headers: selectEmbeddingDestinationHeaders(providerConfig.headers, trimmed),
          }
        : undefined,
      remote: {
        baseUrl: trimmed,
        headers: selectEmbeddingDestinationHeaders(params.headers, trimmed),
      },
      defaultBaseUrl: DEFAULT_OPENAI_EMBEDDING_BASE_URL,
    });
  }
  return resolveEmbeddingDestinationKey(trimmed);
}

function canShareEmbeddingDestination(
  sourceAdapterId: string | undefined,
  targetAdapterId: string | undefined,
): boolean {
  return (
    targetAdapterId === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID &&
    (sourceAdapterId === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID ||
      sourceAdapterId === DEFAULT_MEMORY_EMBEDDING_PROVIDER)
  );
}

function stripProviderScopedMemoryDefaults(cfg: OpenClawConfig): OpenClawConfig {
  const search = cfg.memory?.search;
  if (!search) {
    return cfg;
  }
  const {
    provider: _provider,
    remote: _remote,
    fallback: _fallback,
    model: _model,
    inputFormat: _inputFormat,
    inputType: _inputType,
    queryInputType: _queryInputType,
    queryInstruction: _queryInstruction,
    documentInputType: _documentInputType,
    outputDimensionality: _outputDimensionality,
    local: _local,
    ...shared
  } = search;
  return { ...cfg, memory: { ...cfg.memory, search: shared } };
}

export function isMemorySearchEnabled(cfg: OpenClawConfig, agentId: string): boolean {
  return (
    resolveAgentConfig(cfg, agentId)?.memory?.search?.enabled ?? cfg.memory?.search?.enabled ?? true
  );
}

export function resolveMemorySearchSourceConfig(cfg: OpenClawConfig, agentId: string) {
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const enabled = isMemorySearchEnabled(cfg, agentId);
  const rememberAcrossConversations = resolveRememberAcrossConversations(cfg, agentId);
  const configuredSessionMemory =
    overrides?.experimental?.sessionMemory ?? defaults?.experimental?.sessionMemory ?? false;
  const configuredSources = overrides?.sources ?? defaults?.sources;
  const sessionMemory = rememberAcrossConversations || configuredSessionMemory;
  const searchSources = normalizeSources(configuredSources, sessionMemory);
  const sources = normalizeSources(
    rememberAcrossConversations ? [...searchSources, "sessions"] : configuredSources,
    sessionMemory,
  );
  const sessionSourceExcluded =
    configuredSources?.includes("sessions") === true && !searchSources.includes("sessions");
  return {
    enabled,
    rememberAcrossConversations,
    sources,
    searchSources,
    sessionSourceExcluded,
    extraPaths: normalizeConfiguredMemoryExtraPaths([
      ...(defaults?.extraPaths ?? []),
      ...(overrides?.extraPaths ?? []),
    ]),
    excludePaths: [
      ...new Set(
        [...(defaults?.excludePaths ?? []), ...(overrides?.excludePaths ?? [])].flatMap((entry) => {
          const pattern = entry
            .trim()
            .replaceAll("\\", "/")
            .replace(/^\.?\//, "")
            .replace(/\/$/, "/**");
          return pattern ? [pattern] : [];
        }),
      ),
    ],
    multimodal: normalizeMemoryMultimodalSettings({
      enabled: overrides?.multimodal?.enabled ?? defaults?.multimodal?.enabled,
      modalities: overrides?.multimodal?.modalities ?? defaults?.multimodal?.modalities,
      maxFileBytes: overrides?.multimodal?.maxFileBytes ?? defaults?.multimodal?.maxFileBytes,
    }),
    experimental: { sessionMemory },
  };
}

export function resolveMemorySearchIndexConfig(cfg: OpenClawConfig, agentId: string) {
  const sourceConfig = resolveMemorySearchSourceConfig(cfg, agentId);
  if (!sourceConfig.enabled) {
    return null;
  }
  assertSecretOwnerAvailable("capability", runtimeMemorySecretOwnerId(agentId));
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  return {
    ...sourceConfig,
    query: {
      maxResults:
        overrides?.query?.maxResults ?? defaults?.query?.maxResults ?? DEFAULT_MAX_RESULTS,
      minScore: clampNumber(
        overrides?.query?.minScore ?? defaults?.query?.minScore ?? DEFAULT_MIN_SCORE,
        0,
        1,
      ),
      hybrid: {
        enabled: true,
        vectorWeight: 0.7,
        textWeight: 0.3,
        candidateMultiplier: 4,
        mmr: { enabled: true, lambda: 0.7 },
        temporalDecay: { enabled: true, halfLifeDays: 30 },
      },
    },
    sync: resolveSyncConfig(),
  };
}

function resolveMemorySearchEmbeddingSelectionWithRoute(
  cfg: OpenClawConfig,
  agentId: string,
  useAdapterRoute: boolean,
) {
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const provider = resolveMemorySearchProviderId(overrides?.provider ?? defaults?.provider);
  const sameProvider = useAdapterRoute
    ? isSameMemorySearchRoute(provider, defaults?.provider, cfg)
    : isSameMemorySearchProvider(provider, defaults?.provider);
  const providerDefaults = sameProvider ? defaults : undefined;
  return {
    enabled: overrides?.enabled ?? defaults?.enabled ?? true,
    provider,
    model:
      overrides?.model ??
      providerDefaults?.model ??
      getConfiguredMemoryEmbeddingProvider(provider, cfg)?.defaultModel,
    inputType: overrides?.inputType?.trim() || providerDefaults?.inputType?.trim() || undefined,
    queryInputType:
      overrides?.queryInputType?.trim() || providerDefaults?.queryInputType?.trim() || undefined,
    documentInputType:
      overrides?.documentInputType?.trim() ||
      providerDefaults?.documentInputType?.trim() ||
      undefined,
    outputDimensionality: overrides?.outputDimensionality ?? providerDefaults?.outputDimensionality,
  };
}

export function resolveMemorySearchEmbeddingSelection(cfg: OpenClawConfig, agentId: string) {
  return resolveMemorySearchEmbeddingSelectionWithRoute(cfg, agentId, false);
}

function produceMemorySearchConfig(
  cfg: OpenClawConfig,
  agentId: string,
  options?: {
    scopeInheritedCredentialsToDestination?: boolean;
    skipIndexMediaChecks?: boolean;
    skipFallbackAdapterLookup?: boolean;
    withholdRemoteCredentials?: boolean;
    resolvedProviderAdapters?: readonly {
      providerId: string;
      adapter: MemoryEmbeddingProviderAdapter | undefined;
    }[];
  },
) {
  const indexConfig = resolveMemorySearchIndexConfig(cfg, agentId);
  if (!indexConfig) {
    return null;
  }
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const selection = resolveMemorySearchEmbeddingSelectionWithRoute(
    cfg,
    agentId,
    options?.scopeInheritedCredentialsToDestination === true,
  );
  const provider = selection.provider;
  const resolveConfiguredAdapter = (providerId: string) => {
    const trimmedProviderId = providerId.trim();
    const exact = options?.resolvedProviderAdapters?.find(
      (entry) => entry.providerId.trim() === trimmedProviderId,
    );
    if (exact) {
      return exact.adapter;
    }
    const resolved = options?.resolvedProviderAdapters?.find((entry) =>
      sameConfiguredProviderIdentity(providerId, entry.providerId, cfg),
    );
    return resolved ? resolved.adapter : getConfiguredMemoryEmbeddingProvider(providerId, cfg);
  };
  const primaryAdapter = resolveConfiguredAdapter(provider);
  const sameProvider = options?.scopeInheritedCredentialsToDestination
    ? isSameMemorySearchRoute(provider, defaults?.provider, cfg)
    : isSameMemorySearchProvider(provider, defaults?.provider);
  const providerDefaults = sameProvider ? defaults : undefined;
  const defaultRemote = defaults?.remote;
  const overrideRemote = overrides?.remote;
  const candidateInheritedRemote =
    sameProvider || (overrideRemote?.baseUrl === undefined && defaultRemote?.baseUrl?.trim())
      ? defaultRemote
      : undefined;
  const selectedRemoteBaseUrl =
    overrideRemote?.baseUrl !== undefined
      ? overrideRemote.baseUrl
      : candidateInheritedRemote?.baseUrl;
  let inheritedRemote = candidateInheritedRemote;
  if (options?.scopeInheritedCredentialsToDestination) {
    const selectedRemoteBase = normalizeOptionalString(selectedRemoteBaseUrl);
    const selectedRemoteHeaders = overrideRemote?.headers ?? candidateInheritedRemote?.headers;
    const selectedBaseUrl = selectedRemoteBase ?? resolveConfiguredProviderBaseUrl(provider, cfg);
    const selectedDestination = resolveEmbeddingRouteDestination({
      cfg,
      providerId: provider,
      baseUrl: selectedBaseUrl,
      adapterId: primaryAdapter?.id,
      headers: selectedRemoteHeaders,
    });
    if (selectedRemoteBase !== undefined && selectedDestination === undefined) {
      throw new Error(
        "Invalid memory.search.remote.baseUrl: the saved Memory endpoint is not a valid URL.",
      );
    }
    const inheritsSharedCredential =
      (overrideRemote?.apiKey === undefined && candidateInheritedRemote?.apiKey !== undefined) ||
      (overrideRemote?.headers === undefined && candidateInheritedRemote?.headers !== undefined);
    if (candidateInheritedRemote && inheritsSharedCredential) {
      const defaultProviderId = resolveMemorySearchProviderId(defaults?.provider);
      const defaultAdapter = resolveConfiguredAdapter(defaultProviderId);
      const defaultAdapterId =
        defaultAdapter?.id ??
        (defaultProviderId === DEFAULT_MEMORY_EMBEDDING_PROVIDER
          ? DEFAULT_MEMORY_EMBEDDING_PROVIDER
          : undefined);
      const defaultBaseUrl =
        normalizeOptionalString(defaultRemote?.baseUrl) ??
        resolveConfiguredProviderBaseUrl(defaultProviderId, cfg);
      const defaultDestination = resolveEmbeddingRouteDestination({
        cfg,
        providerId: defaultProviderId,
        baseUrl: defaultBaseUrl,
        adapterId: defaultAdapterId,
        headers: defaultRemote?.headers,
      });
      inheritedRemote =
        canShareEmbeddingDestination(defaultAdapterId, primaryAdapter?.id) &&
        defaultDestination !== undefined &&
        selectedDestination === defaultDestination
          ? candidateInheritedRemote
          : {
              ...candidateInheritedRemote,
              apiKey: undefined,
              headers: undefined,
            };
    } else if (candidateInheritedRemote) {
      inheritedRemote = {
        ...candidateInheritedRemote,
        apiKey: undefined,
        headers: undefined,
      };
    }
  }
  const configuredFallback = options?.skipFallbackAdapterLookup
    ? "none"
    : (overrides?.fallback ?? defaults?.fallback ?? "none");
  const fallback = configuredFallback.toLowerCase() === "none" ? "none" : configuredFallback;
  const fallbackAdapter =
    normalizeProviderId(provider) !== "none" && fallback && fallback !== "none"
      ? getConfiguredMemoryEmbeddingProvider(fallback, cfg)
      : undefined;
  const hasRemoteConfig = [overrideRemote, defaultRemote].some(
    (remote) => remote?.baseUrl || remote?.apiKey || remote?.headers,
  );
  const includeRemote =
    hasRemoteConfig ||
    primaryAdapter?.transport !== "local" ||
    fallbackAdapter?.transport === "remote";
  const remote = includeRemote
    ? {
        baseUrl: overrideRemote?.baseUrl ?? inheritedRemote?.baseUrl,
        apiKey: options?.withholdRemoteCredentials
          ? undefined
          : (overrideRemote?.apiKey ?? inheritedRemote?.apiKey),
        headers: options?.withholdRemoteCredentials
          ? undefined
          : (overrideRemote?.headers ?? inheritedRemote?.headers),
        batch: {
          enabled: overrideRemote?.batch?.enabled ?? defaultRemote?.batch?.enabled ?? false,
          wait: true,
          concurrency: 2,
          pollIntervalMs: 2_000,
          timeoutMinutes: 60,
        },
      }
    : undefined;
  const { inputType, queryInputType, documentInputType, outputDimensionality } = selection;
  const model = selection.model ?? "";
  const configuredMultimodal = indexConfig.multimodal;
  const configuredMediaActive = isMemoryMultimodalEnabled(configuredMultimodal);
  const supportedMedia =
    configuredMediaActive &&
    primaryAdapter &&
    (primaryAdapter.mediaModalities?.({ model }) ??
      (primaryAdapter.supportsMultimodalEmbeddings?.({ model }) ? ["image", "audio"] : []));
  const skippedModalities = supportedMedia
    ? configuredMultimodal.modalities.filter((modality) => !supportedMedia.includes(modality))
    : [];
  const allowPartial = overrides?.multimodal?.allowPartial ?? defaults?.multimodal?.allowPartial;
  const validateIndexMedia = !options?.skipIndexMediaChecks;
  if (validateIndexMedia && skippedModalities.length && !allowPartial) {
    throw new Error(
      `memory.search.multimodal requires a provider adapter that supports multimodal embeddings for the configured model. Unsupported modalities: ${skippedModalities.join(", ")}.`,
    );
  }
  if (validateIndexMedia && configuredMediaActive && fallback !== "none") {
    throw new Error(
      'memory.search.multimodal does not support memory.search.fallback. Set fallback to "none".',
    );
  }
  const multimodal =
    validateIndexMedia && skippedModalities.length
      ? {
          ...configuredMultimodal,
          modalities: configuredMultimodal.modalities.filter(
            (modality) => !skippedModalities.includes(modality),
          ),
          skippedModalities,
        }
      : configuredMultimodal;
  return {
    ...indexConfig,
    multimodal,
    provider,
    remote,
    fallback,
    model,
    inputFormat: overrides?.inputFormat ?? providerDefaults?.inputFormat,
    inputType,
    queryInputType,
    queryInstruction:
      (overrides?.queryInstruction ?? providerDefaults?.queryInstruction) || undefined,
    documentInputType,
    outputDimensionality,
    local: { modelPath: overrides?.local?.modelPath ?? defaults?.local?.modelPath },
    store: {
      driver: "sqlite" as const,
      databasePath: resolveOpenClawAgentSqlitePath({ agentId, env: process.env }),
      fts: {
        tokenizer:
          overrides?.store?.fts?.tokenizer ?? defaults?.store?.fts?.tokenizer ?? "unicode61",
      },
      vector: {
        enabled: overrides?.store?.vector?.enabled ?? defaults?.store?.vector?.enabled ?? true,
        extensionPath:
          overrides?.store?.vector?.extensionPath ?? defaults?.store?.vector?.extensionPath,
      },
    },
    chunking: { tokens: 400, overlap: 80 },
    cache: {
      enabled: overrides?.cache?.enabled ?? defaults?.cache?.enabled ?? DEFAULT_CACHE_ENABLED,
      maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
    },
  };
}

export function resolveMemorySearchConfigForProvider(
  cfg: OpenClawConfig,
  agentId: string,
  requestedProvider: string,
): ResolvedMemorySearchConfig | null {
  const requested = requestedProvider.trim();
  if (!requested || requested.toLowerCase() === "auto") {
    return null;
  }
  const requestedAdapter = resolveProviderOnlyEmbeddingAdapter(requested, cfg);
  if (
    requestedAdapter?.id !== OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID ||
    requestedAdapter.defaultModel
  ) {
    return null;
  }
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const memoryProvider = resolveMemorySearchProviderId(overrides?.provider ?? defaults?.provider);
  if (!sameConfiguredProviderIdentity(memoryProvider, requested, cfg)) {
    return null;
  }
  const memoryAdapter = resolveProviderOnlyEmbeddingAdapter(memoryProvider, cfg);
  if (memoryAdapter?.id !== requestedAdapter.id) {
    return null;
  }
  const defaultProvider = resolveMemorySearchProviderId(defaults?.provider);
  const defaultAdapter = resolveProviderOnlyEmbeddingAdapter(defaultProvider, cfg);
  const savedRouterBaseUrl = normalizeOptionalString(defaults?.remote?.baseUrl);
  const usesSeparateProviderDefaults =
    overrides?.provider !== undefined && !sameProviderRoute(memoryProvider, defaultProvider, cfg);
  const recognizedSharedRouter =
    defaultAdapter?.transport === "remote" ||
    (defaultAdapter === undefined && defaultProvider === DEFAULT_MEMORY_EMBEDDING_PROVIDER);
  const keepsInheritedSharedRouter =
    usesSeparateProviderDefaults &&
    recognizedSharedRouter &&
    defaultAdapter?.id !== OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID &&
    overrides?.remote?.baseUrl === undefined &&
    savedRouterBaseUrl !== undefined;
  const stripsProviderDefaults = usesSeparateProviderDefaults && !keepsInheritedSharedRouter;
  const savedDestination = resolveEmbeddingRouteDestination({
    cfg,
    providerId: memoryProvider,
    baseUrl: savedRouterBaseUrl,
    adapterId: requestedAdapter?.id,
    headers: overrides?.remote?.headers ?? defaults?.remote?.headers,
  });
  const providerOnlyDestination = resolveEmbeddingRouteDestination({
    cfg,
    providerId: memoryProvider,
    baseUrl: resolveConfiguredProviderBaseUrl(memoryProvider, cfg),
    adapterId: requestedAdapter?.id,
    headers: overrides?.remote?.headers,
  });
  const withholdRemoteCredentials =
    stripsProviderDefaults &&
    overrides?.remote !== undefined &&
    overrides.remote.baseUrl === undefined &&
    savedRouterBaseUrl !== undefined &&
    (savedDestination === undefined || savedDestination !== providerOnlyDestination);
  const memoryConfig = stripsProviderDefaults ? stripProviderScopedMemoryDefaults(cfg) : cfg;
  const inheritedModel = produceMemorySearchConfig(memoryConfig, agentId, {
    scopeInheritedCredentialsToDestination: true,
    skipIndexMediaChecks: true,
    skipFallbackAdapterLookup: true,
    withholdRemoteCredentials,
    resolvedProviderAdapters: [
      { providerId: memoryProvider, adapter: requestedAdapter },
      { providerId: defaultProvider, adapter: defaultAdapter },
    ],
  });
  if (!inheritedModel) {
    return null;
  }
  return {
    ...inheritedModel,
    model: normalizeInheritedEmbeddingModel(
      inheritedModel.model,
      inheritedModel.provider,
      requested,
    ),
  };
}

function normalizeInheritedEmbeddingModel(
  model: string,
  provider: string,
  requestedProvider: string,
): string {
  const trimmed = model.trim();
  const savedProvider = provider.trim();
  if (!trimmed || !savedProvider) {
    return trimmed;
  }
  const wireModel = stripOpenAICompatibleEmbeddingModelPrefix(trimmed, savedProvider);
  const adapterPrefixes = resolveOpenAICompatibleEmbeddingModelPrefixes(requestedProvider);
  if ([...adapterPrefixes].some((adapterPrefix) => wireModel.startsWith(adapterPrefix))) {
    return `${requestedProvider.trim()}/${wireModel}`;
  }
  return wireModel;
}

export function resolveMemorySearchConfig(
  cfg: OpenClawConfig,
  agentId: string,
): ResolvedMemorySearchConfig | null {
  return produceMemorySearchConfig(cfg, agentId);
}

function resolveSyncConfig() {
  return {
    onSessionStart: true,
    onSearch: true,
    watch: true,
    watchDebounceMs: 1500,
    intervalMinutes: 0,
    embeddingBatchTimeoutSeconds: undefined,
    sessions: {
      deltaBytes: 100_000,
      deltaMessages: 50,
      postCompactionForce: true,
    },
  };
}

export function resolveMemorySearchSyncConfig(
  cfg: OpenClawConfig,
  agentId: string,
): ResolvedMemorySearchSyncConfig | null {
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const enabled = overrides?.enabled ?? defaults?.enabled ?? true;
  if (!enabled) {
    return null;
  }
  return resolveSyncConfig();
}
