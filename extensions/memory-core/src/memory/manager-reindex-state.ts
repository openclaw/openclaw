import { resolveEmbeddingInputFormatVersion } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import {
  hashText,
  MEMORY_CHUNKING_VERSION,
  normalizeExtraMemoryPathEntries,
  type MemoryExtraPath,
  type MemoryIndexIdentityState as HostMemoryIndexIdentityState,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";

export type MemoryIndexIdentityState =
  | Exclude<HostMemoryIndexIdentityState, { status: "mismatched"; owner: "openclaw" }>
  | (Extract<HostMemoryIndexIdentityState, { status: "mismatched"; owner: "openclaw" }> & {
      versionOrder: "older" | "newer";
    });

export type MemoryIndexMeta = {
  model: string;
  provider: string;
  providerKey?: string;
  sources?: MemorySource[];
  scopeHash?: string;
  chunkTokens: number;
  chunkOverlap: number;
  chunkingVersion?: number;
  embeddingInputFormatVersion?: number;
  vectorDims?: number;
  ftsTokenizer?: string;
  provenanceVersion?: number;
};

export const MEMORY_INDEX_PROVENANCE_VERSION = 1;

export type MemoryIndexProviderIdentity = {
  provider: string;
  model: string;
  providerKey: string;
};

export function canUpgradeMemoryIndexProviderKey(
  state: MemoryIndexIdentityState,
  meta: MemoryIndexMeta,
  identities: MemoryIndexProviderIdentity[],
): boolean {
  const [canonical, ...aliases] = identities;
  if (
    !canonical ||
    meta.provider !== canonical.provider ||
    meta.model !== canonical.model ||
    !meta.providerKey ||
    meta.providerKey === canonical.providerKey ||
    !aliases.some(
      (alias) =>
        alias.provider === meta.provider &&
        alias.model === meta.model &&
        alias.providerKey === meta.providerKey,
    )
  ) {
    return false;
  }
  return (
    state.status === "valid" ||
    (state.status === "mismatched" &&
      state.owner === "openclaw" &&
      state.code === "chunking_version" &&
      state.versionOrder === "older" &&
      state.chunkingVersionOnly === true &&
      (meta.embeddingInputFormatVersion ?? 0) ===
        resolveEmbeddingInputFormatVersion(canonical.model))
  );
}

export function matchesPublishedSettings(key: string, published?: string): boolean {
  return published === key || published?.startsWith(`${key}:`) === true;
}

export function resolveMemoryIndexProviderIdentities(params: {
  provider: { id: string; model: string; weightsSha256?: string } | null;
  cacheKeyData?: Record<string, unknown>;
  aliases?: Array<{ model: string; cacheKeyData: Record<string, unknown> }>;
  documentPrefix?: string;
}): MemoryIndexProviderIdentity[] {
  const provider = params.provider ?? { id: "none", model: "fts-only" };
  const candidates = [
    {
      model: provider.model,
      cacheKeyData: params.cacheKeyData ?? { provider: provider.id, model: provider.model },
    },
    ...(params.provider ? (params.aliases ?? []) : []),
  ];
  const embeddingInputFormatVersion = resolveEmbeddingInputFormatVersion(provider.model);
  // Explicit formatting also disables provider-owned templates, including an empty prefix.
  const documentPrefix = params.provider ? params.documentPrefix : undefined;
  const seen = new Set<string>();
  const identities: MemoryIndexProviderIdentity[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const cacheKeyData =
      embeddingInputFormatVersion || documentPrefix !== undefined
        ? {
            provider: candidate.cacheKeyData,
            embeddingInputFormatVersion,
            ...(documentPrefix !== undefined ? { documentPrefix } : {}),
          }
        : candidate.cacheKeyData;
    const settingsKey = hashText(JSON.stringify(cacheKeyData));
    const providerKey = params.provider?.weightsSha256
      ? `${settingsKey}:${params.provider.weightsSha256}`
      : settingsKey;
    const key = `${candidate.model}\u0000${providerKey}`;
    if ((index > 0 && !candidate.model) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    identities.push({
      provider: provider.id,
      model: candidate.model,
      providerKey,
    });
  }
  return identities;
}

export function resolveConfiguredSourcesForMeta(sources: Iterable<MemorySource>): MemorySource[] {
  const normalized = Array.from(sources)
    .filter((source): source is MemorySource => source === "memory" || source === "sessions")
    .toSorted((left, right) => left.localeCompare(right));
  return normalized.length > 0 ? normalized : ["memory"];
}

function normalizeMetaSources(meta: MemoryIndexMeta): MemorySource[] {
  // Older indexes without sources retain the same default as empty configuration.
  return resolveConfiguredSourcesForMeta(new Set(Array.isArray(meta.sources) ? meta.sources : []));
}

function configuredMetaSourcesDiffer(params: {
  meta: MemoryIndexMeta;
  configuredSources: MemorySource[];
}): boolean {
  const metaSources = normalizeMetaSources(params.meta);
  if (metaSources.length !== params.configuredSources.length) {
    return true;
  }
  return metaSources.some((source, index) => source !== params.configuredSources[index]);
}

function openClawIndexMismatch(
  code: Extract<MemoryIndexIdentityState, { owner: "openclaw"; status: "mismatched" }>["code"],
  reason: string,
  versionOrder: "older" | "newer",
): Extract<MemoryIndexIdentityState, { owner: "openclaw"; status: "mismatched" }> {
  return { status: "mismatched", reason, code, owner: "openclaw", versionOrder };
}

function configuredIndexMismatch(
  code:
    | "model"
    | "provider"
    | "provider_settings"
    | "sources"
    | "scope"
    | "chunking"
    | "vector_dims"
    | "fts_tokenizer",
  reason: string,
): MemoryIndexIdentityState {
  return { status: "mismatched", reason, code, owner: "configuration" };
}

export function resolveConfiguredScopeHash(params: {
  workspaceDir: string;
  extraPaths?: MemoryExtraPath[];
  excludePaths?: readonly string[];
  multimodal: {
    enabled: boolean;
    modalities: string[];
    maxFileBytes: number;
  };
}): string {
  const extraPaths = normalizeExtraMemoryPathEntries(params.workspaceDir, params.extraPaths)
    .map((entry) => {
      const path = entry.path.replaceAll("\\", "/");
      return entry.pattern ? { path, pattern: entry.pattern } : path;
    })
    // Scope hashes persist across runtimes; locale collation can equate distinct paths.
    .toSorted((left, right) => {
      const leftKey = JSON.stringify(left);
      const rightKey = JSON.stringify(right);
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  return hashText(
    JSON.stringify({
      extraPaths,
      ...(params.excludePaths?.length
        ? { excludePaths: [...new Set(params.excludePaths)].toSorted() }
        : {}),
      multimodal: {
        enabled: params.multimodal.enabled,
        modalities: [...params.multimodal.modalities].toSorted(),
        maxFileBytes: params.multimodal.maxFileBytes,
      },
    }),
  );
}

type MemoryIndexIdentityParams = {
  meta: MemoryIndexMeta | null;
  provider: { id: string; model?: string } | null;
  providerKey?: string;
  providerAliases?: Array<Pick<MemoryIndexProviderIdentity, "model" | "providerKey">>;
  providerKeyKnown?: boolean;
  configuredSources: MemorySource[];
  configuredScopeHash: string;
  chunkTokens: number;
  chunkOverlap: number;
  vectorReady: boolean;
  hasIndexedChunks?: boolean;
  ftsTokenizer: string;
};

function resolveConfigurationIndexIdentityState(
  params: Omit<MemoryIndexIdentityParams, "meta">,
  meta: MemoryIndexMeta,
): MemoryIndexIdentityState {
  const expectedModel =
    params.provider && params.provider.model === undefined
      ? undefined
      : params.provider?.model?.trim() || "fts-only";
  const matchingModelIdentities = [
    { model: expectedModel, providerKey: params.providerKey },
    ...(params.providerAliases ?? []),
  ].filter((identity) => identity.model === meta.model);
  if (expectedModel !== undefined && matchingModelIdentities.length === 0) {
    return configuredIndexMismatch(
      "model",
      `index was built for model ${meta.model}, expected ${expectedModel}`,
    );
  }
  const expectedProvider = params.provider ? params.provider.id : "none";
  if (meta.provider !== expectedProvider) {
    return configuredIndexMismatch(
      "provider",
      `index was built for provider ${meta.provider}, expected ${expectedProvider}`,
    );
  }
  if (
    expectedModel !== undefined &&
    params.providerKeyKnown !== false &&
    !matchingModelIdentities.some((identity) => identity.providerKey === meta.providerKey)
  ) {
    const [settingsKey, weights] = params.providerKey?.split(":") ?? [];
    if (
      settingsKey &&
      matchesPublishedSettings(settingsKey, meta.providerKey) &&
      (weights || /^[0-9a-f]{64}:[0-9a-f]{64}$/u.test(meta.providerKey ?? ""))
    ) {
      return {
        ...openClawIndexMismatch("embedding_weights", "embedding model weights changed", "older"),
        lexicalCompatible: resolveContentScopeIdentityState(params, meta).status === "valid",
      };
    }
    return configuredIndexMismatch("provider_settings", "index provider settings changed");
  }
  const contentIdentity = resolveContentScopeIdentityState(params, meta);
  if (contentIdentity.status !== "valid") {
    return contentIdentity;
  }
  if (params.vectorReady && params.hasIndexedChunks !== false && !meta.vectorDims) {
    return configuredIndexMismatch("vector_dims", "index vector dimensions are missing");
  }
  return { status: "valid" };
}

// The constraints that decide whether stored keyword rows still describe the
// configured corpus. Embedding identity is deliberately absent: keyword reads
// never consume embeddings, so a changed model or an unavailable provider must
// not lock the last published keyword index away.
function resolveContentScopeIdentityState(
  params: Omit<MemoryIndexIdentityParams, "meta">,
  meta: MemoryIndexMeta,
): MemoryIndexIdentityState {
  if (configuredMetaSourcesDiffer({ meta, configuredSources: params.configuredSources })) {
    return configuredIndexMismatch("sources", "index sources changed");
  }
  if (meta.scopeHash !== params.configuredScopeHash) {
    return configuredIndexMismatch("scope", "index scope changed");
  }
  if (meta.chunkTokens !== params.chunkTokens || meta.chunkOverlap !== params.chunkOverlap) {
    return configuredIndexMismatch("chunking", "index chunking changed");
  }
  if ((meta.ftsTokenizer ?? "unicode61") !== params.ftsTokenizer) {
    return configuredIndexMismatch("fts_tokenizer", "index FTS tokenizer changed");
  }
  return { status: "valid" };
}

export function resolveMemoryIndexIdentityState(
  params: MemoryIndexIdentityParams,
): MemoryIndexIdentityState {
  const { meta } = params;
  if (!meta) {
    return {
      status: "missing",
      reason: "index metadata is missing",
      code: "metadata_missing",
      owner: "openclaw",
    };
  }
  // Interpret format revisions against the model that produced the stored vectors.
  const indexedModel =
    meta.provider === params.provider?.id &&
    params.providerAliases?.some(({ model }) => model === meta.model)
      ? (params.provider?.model ?? meta.model)
      : meta.model;
  const embeddingInputFormatVersion = resolveEmbeddingInputFormatVersion(indexedModel);
  // A newer dimension wins over an older one: a rollback cannot rewrite that index.
  const newerVersion =
    (meta.provenanceVersion ?? 0) > MEMORY_INDEX_PROVENANCE_VERSION
      ? "provenance_version"
      : (meta.chunkingVersion ?? 0) > MEMORY_CHUNKING_VERSION
        ? "chunking_version"
        : (meta.embeddingInputFormatVersion ?? 0) > embeddingInputFormatVersion
          ? "embedding_input_format"
          : undefined;
  if (newerVersion) {
    return openClawIndexMismatch(
      newerVersion,
      "the index was written by a newer OpenClaw version; upgrade OpenClaw or reindex explicitly",
      "newer",
    );
  }
  if ((meta.provenanceVersion ?? 0) < MEMORY_INDEX_PROVENANCE_VERSION) {
    return openClawIndexMismatch(
      "provenance_version",
      "index provenance classifier changed",
      "older",
    );
  }
  const olderFormat =
    (meta.chunkingVersion ?? 0) < MEMORY_CHUNKING_VERSION
      ? "chunking_version"
      : (meta.embeddingInputFormatVersion ?? 0) < embeddingInputFormatVersion
        ? "embedding_input_format"
        : undefined;
  if (olderFormat) {
    // These upgrades preserve lexical rows only while source/scope identity still matches.
    return {
      ...openClawIndexMismatch(
        olderFormat,
        olderFormat === "chunking_version"
          ? "index chunking implementation changed"
          : "index embedding input format changed",
        "older",
      ),
      ...(resolveContentScopeIdentityState(params, meta).status === "valid"
        ? olderFormat === "chunking_version"
          ? { chunkingVersionOnly: true }
          : { lexicalCompatible: true }
        : {}),
    };
  }
  return resolveConfigurationIndexIdentityState(params, meta);
}
