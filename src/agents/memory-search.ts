import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { embeddingProviderOwnsDestination } from "../../packages/memory-host-sdk/src/host/embedding-destination.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  normalizeConfiguredMemoryExtraPaths,
  resolveRememberAcrossConversations,
} from "../memory-host-sdk/host/config-utils.js";
import {
  isMemoryMultimodalEnabled,
  normalizeMemoryMultimodalSettings,
} from "../memory-host-sdk/multimodal.js";
import { OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID } from "../plugins/embedding-provider-config.js";
import { getMemoryEmbeddingProvider } from "../plugins/memory-embedding-provider-runtime.js";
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

function getConfiguredMemoryEmbeddingProvider(providerId: string, cfg: OpenClawConfig) {
  if (normalizeProviderId(providerId) === "none") {
    return undefined;
  }
  return getMemoryEmbeddingProvider(providerId, cfg);
}

function normalizeProviderRoute(provider: string): string {
  return provider.trim().toLowerCase();
}

function findConfiguredProviderKey(providerId: string, cfg: OpenClawConfig): string | undefined {
  const providers = cfg.models?.providers;
  const id = providerId.trim();
  if (!providers || !id) {
    return undefined;
  }
  if (Object.hasOwn(providers, id)) {
    return id;
  }
  const normalized = normalizeProviderId(id);
  return Object.keys(providers).find((key) => normalizeProviderId(key) === normalized);
}

function sameProviderRoute(left: string, right: string, cfg: OpenClawConfig): boolean {
  if (normalizeProviderRoute(left) === normalizeProviderRoute(right)) {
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
  if (normalizeProviderRoute(left) !== normalizeProviderRoute(right)) {
    return false;
  }
  const leftKey = findConfiguredProviderKey(left, cfg);
  const rightKey = findConfiguredProviderKey(right, cfg);
  if (leftKey !== undefined || rightKey !== undefined) {
    return leftKey !== undefined && leftKey === rightKey;
  }
  return true;
}

function resolveConfiguredProviderBaseUrl(
  providerId: string,
  cfg: OpenClawConfig,
): string | undefined {
  const providers = cfg.models?.providers;
  const key = findConfiguredProviderKey(providerId, cfg);
  const baseUrl = key ? providers?.[key]?.baseUrl?.trim() : undefined;
  return baseUrl || undefined;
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
    multimodal: _multimodal,
    ...shared
  } = search;
  return { ...cfg, memory: { ...cfg.memory, search: shared } };
}

export function resolveMemorySearchSourceConfig(cfg: OpenClawConfig, agentId: string) {
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const enabled = overrides?.enabled ?? defaults?.enabled ?? true;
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

export function resolveMemorySearchEmbeddingSelection(cfg: OpenClawConfig, agentId: string) {
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const provider = resolveMemorySearchProviderId(overrides?.provider ?? defaults?.provider);
  const providerDefaults = isSameMemorySearchProvider(provider, defaults?.provider)
    ? defaults
    : undefined;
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

function produceMemorySearchConfig(
  cfg: OpenClawConfig,
  agentId: string,
  options?: { scopeInheritedCredentialsToDestination?: boolean },
) {
  const indexConfig = resolveMemorySearchIndexConfig(cfg, agentId);
  if (!indexConfig) {
    return null;
  }
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const selection = resolveMemorySearchEmbeddingSelection(cfg, agentId);
  const provider = selection.provider;
  const primaryAdapter = getConfiguredMemoryEmbeddingProvider(provider, cfg);
  const sameProvider = isSameMemorySearchProvider(provider, defaults?.provider);
  const providerDefaults = sameProvider ? defaults : undefined;
  const defaultRemote = defaults?.remote;
  const overrideRemote = overrides?.remote;
  const candidateInheritedRemote =
    sameProvider || (overrideRemote?.baseUrl === undefined && defaultRemote?.baseUrl?.trim())
      ? defaultRemote
      : undefined;
  let inheritedRemote = candidateInheritedRemote;
  if (options?.scopeInheritedCredentialsToDestination && candidateInheritedRemote) {
    const defaultDestinationUrl =
      defaultRemote?.baseUrl?.trim() ||
      resolveConfiguredProviderBaseUrl(
        resolveMemorySearchProviderId(defaults?.provider ?? provider),
        cfg,
      );
    const overrideBaseUrl = overrideRemote?.baseUrl;
    const sameDestination =
      overrideBaseUrl === undefined ||
      (defaultDestinationUrl !== undefined &&
        overrideBaseUrl.trim().length > 0 &&
        embeddingProviderOwnsDestination({
          baseUrl: overrideBaseUrl.trim(),
          providerBaseUrl: defaultDestinationUrl,
        }));
    inheritedRemote = sameDestination ? candidateInheritedRemote : undefined;
  }
  const configuredFallback = overrides?.fallback ?? defaults?.fallback ?? "none";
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
        apiKey: overrideRemote?.apiKey ?? inheritedRemote?.apiKey,
        headers: overrideRemote?.headers ?? inheritedRemote?.headers,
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
  if (skippedModalities.length && !allowPartial) {
    throw new Error(
      `memory.search.multimodal requires a provider adapter that supports multimodal embeddings for the configured model. Unsupported modalities: ${skippedModalities.join(", ")}.`,
    );
  }
  if (configuredMediaActive && fallback !== "none") {
    throw new Error(
      'memory.search.multimodal does not support memory.search.fallback. Set fallback to "none".',
    );
  }
  const multimodal = skippedModalities.length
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

function resolveRequestedProviderMemorySearchConfig(
  cfg: OpenClawConfig,
  agentId: string,
  requestedProvider: string,
): ResolvedMemorySearchConfig | null {
  const requested = requestedProvider.trim();
  if (!requested) {
    return null;
  }
  const resolvedRequested = requested.toLowerCase() === "auto" ? "openai" : requested;
  const requestedAdapter = getMemoryEmbeddingProvider(resolvedRequested, cfg);
  if (
    requestedAdapter?.id !== OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID ||
    requestedAdapter.defaultModel
  ) {
    return null;
  }
  const defaults = cfg.memory?.search;
  const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
  const memoryProvider = resolveMemorySearchProviderId(overrides?.provider ?? defaults?.provider);
  if (
    memoryProvider === "none" ||
    !sameConfiguredProviderIdentity(memoryProvider, resolvedRequested, cfg)
  ) {
    return null;
  }
  const defaultProvider = resolveMemorySearchProviderId(defaults?.provider);
  const memoryConfig =
    overrides?.provider !== undefined && !sameProviderRoute(memoryProvider, defaultProvider, cfg)
      ? stripProviderScopedMemoryDefaults(cfg)
      : cfg;
  return produceMemorySearchConfig(memoryConfig, agentId, {
    scopeInheritedCredentialsToDestination: true,
  });
}

export function resolveMemorySearchConfig(
  cfg: OpenClawConfig,
  agentId: string,
  options?: { requestedProvider?: string },
): ResolvedMemorySearchConfig | null {
  if (options?.requestedProvider !== undefined) {
    return resolveRequestedProviderMemorySearchConfig(cfg, agentId, options.requestedProvider);
  }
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
