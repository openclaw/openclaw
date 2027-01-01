import {
  hashText,
  MEMORY_CHUNKING_VERSION,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { describe, expect, it } from "vitest";
import {
  canRepairIndexConfiguration,
  canUpgradeMemoryIndexProviderKey,
  MEMORY_INDEX_PROVENANCE_VERSION,
  resolveConfiguredScopeHash,
  resolveConfiguredSourcesForMeta,
  resolveMemoryIndexProviderIdentities,
  resolveMemoryIndexIdentityState,
  type MemoryIndexMeta,
} from "./manager-reindex-state.js";

function createMeta(overrides: Partial<MemoryIndexMeta> = {}): MemoryIndexMeta {
  return {
    model: "mock-embed-v1",
    provider: "openai",
    providerKey: "provider-key-v1",
    sources: ["memory"],
    scopeHash: "scope-v1",
    chunkTokens: 4000,
    chunkOverlap: 0,
    chunkingVersion: MEMORY_CHUNKING_VERSION,
    ftsTokenizer: "unicode61",
    provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION,
    ...overrides,
  };
}

function createIdentityParams(
  overrides: Partial<Parameters<typeof resolveMemoryIndexIdentityState>[0]> = {},
) {
  return {
    meta: createMeta(),
    provider: { id: "openai", model: "mock-embed-v1" },
    providerKey: "provider-key-v1",
    configuredSources: ["memory"] as MemorySource[],
    configuredScopeHash: "scope-v1",
    chunkTokens: 4000,
    chunkOverlap: 0,
    vectorReady: false,
    hasIndexedChunks: true,
    ftsTokenizer: "unicode61",
    ...overrides,
  };
}

function identity(overrides: Parameters<typeof createIdentityParams>[0] = {}) {
  return resolveMemoryIndexIdentityState(createIdentityParams(overrides));
}

const defaultMultimodal = { enabled: false, modalities: [], maxFileBytes: 20 * 1024 * 1024 };
const scope = (
  extraPaths: Parameters<typeof resolveConfiguredScopeHash>[0]["extraPaths"],
  multimodal: Parameters<typeof resolveConfiguredScopeHash>[0]["multimodal"] = defaultMultimodal,
) => resolveConfiguredScopeHash({ workspaceDir: "/tmp/workspace", extraPaths, multimodal });

describe("memory reindex state", () => {
  it("limits identity rebuilds to confirmed predecessor settings and matching content", () => {
    const model = "old-instance";
    const cacheKeyData = { provider: "openai", model };
    const documentPrefix = "passage: ";
    const [previous] = resolveMemoryIndexProviderIdentities({
      provider: { id: "openai", model },
      cacheKeyData,
      documentPrefix,
    });
    const params = createIdentityParams({
      meta: createMeta({ model, providerKey: previous?.providerKey }),
      providerRebuildFrom: { model, cacheKeyData },
      documentPrefix,
    });
    const check = (overrides: Partial<typeof params> = {}) =>
      resolveMemoryIndexIdentityState({ ...params, ...overrides });
    expect(check()).toMatchObject({
      status: "mismatched",
      owner: "openclaw",
      code: "embedding_weights",
      versionOrder: "older",
      lexicalCompatible: true,
    });
    for (const change of [
      { configuredSources: ["memory", "sessions"] as MemorySource[] },
      { configuredScopeHash: "different" },
      { chunkTokens: params.chunkTokens + 1 },
      { chunkOverlap: params.chunkOverlap + 1 },
      { ftsTokenizer: "trigram" },
      { documentPrefix: "" },
      { providerKeyKnown: false },
      { provider: { id: "other", model: "mock-embed-v1" } },
      { providerRebuildFrom: undefined },
    ]) {
      const state = check(change);
      expect(state).toMatchObject({ status: "mismatched", owner: "configuration", code: "model" });
      expect(canRepairIndexConfiguration(state, params.meta)).toBe(false);
    }
  });

  it("reports configuration changes that come with a format upgrade", () => {
    const older = (overrides: Parameters<typeof identity>[0] = {}) =>
      identity({
        meta: createMeta({ chunkingVersion: MEMORY_CHUNKING_VERSION - 1, vectorDims: 768 }),
        ...overrides,
      });
    const { provider } = createIdentityParams();
    expect(older()).not.toHaveProperty("configurationChanged");
    for (const change of [
      { provider: { ...provider!, model: "other-model" } },
      { provider: { ...provider!, id: "other-provider" } },
      { providerKey: "other-settings" },
      { provider: { ...provider!, dimensions: 256 } },
      { provider: null },
    ]) {
      expect(older(change)).toMatchObject({
        code: "chunking_version",
        chunkingVersionOnly: true,
        configurationChanged: true,
      });
    }
  });

  it("rebuilds an index only for a changed or previously unknown weight digest in the same settings", () => {
    const provider = { id: "local", model: "https://models.example/model.gguf" };
    const key = (weightsSha256?: string, dimensions = 768) =>
      resolveMemoryIndexProviderIdentities({
        provider: { ...provider, weightsSha256 },
        cacheKeyData: { dimensions },
      })[0]!.providerKey;
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const compare = (published: string, current = key(second)) =>
      identity({
        provider,
        providerKey: current,
        meta: createMeta({ provider: provider.id, model: provider.model, providerKey: published }),
      });
    for (const old of [key(), key(first)]) {
      expect(compare(old)).toMatchObject({ status: "mismatched", code: "embedding_weights" });
    }
    expect(compare(key(second))).toEqual({ status: "valid" });
    expect(compare(key(first), key())).toMatchObject({ code: "embedding_weights" });
    expect(compare(`${key()}:other`, key())).toMatchObject({ code: "provider_settings" });
    expect(compare(key(first, 256))).toMatchObject({ code: "provider_settings" });
    const upgraded = (published: string) =>
      identity({
        provider,
        providerKey: key(second),
        meta: createMeta({
          provider: provider.id,
          model: provider.model,
          providerKey: published,
          chunkingVersion: MEMORY_CHUNKING_VERSION - 1,
        }),
      });
    expect(upgraded(key(first))).toMatchObject({
      code: "chunking_version",
      chunkingVersionOnly: true,
      configurationChanged: true,
    });
    expect(upgraded(key(second))).not.toHaveProperty("configurationChanged");
  });

  it.each<[string, Partial<MemoryIndexMeta>, boolean]>([
    ["valid", {}, true],
    ["older chunking", { chunkingVersion: MEMORY_CHUNKING_VERSION - 1 }, true],
    ["newer chunking", { chunkingVersion: MEMORY_CHUNKING_VERSION + 1 }, false],
    ["older provenance", { provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION - 1 }, false],
    ["newer provenance", { provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION + 1 }, false],
    ["older format", { embeddingInputFormatVersion: 0 }, false],
    ["newer format", { embeddingInputFormatVersion: 2 }, false],
    [
      "older chunking and format",
      { chunkingVersion: MEMORY_CHUNKING_VERSION - 1, embeddingInputFormatVersion: 0 },
      false,
    ],
    ["changed scope", { scopeHash: "other" }, false],
    ["undeclared provider", { provider: "other" }, false],
    ["undeclared model", { model: "other" }, false],
    ["undeclared key", { providerKey: "other" }, false],
    ["already canonical", { providerKey: "current" }, false],
  ])("promotes only compatible published aliases: %s", (_name, overrides, eligible) => {
    const provider = { id: "openai", model: "embeddinggemma" };
    const alias = { model: provider.model, providerKey: "legacy" };
    const meta = createMeta({
      ...alias,
      embeddingInputFormatVersion: 1,
      ...overrides,
    });
    const state = resolveMemoryIndexIdentityState(
      createIdentityParams({ provider, providerKey: "current", providerAliases: [alias], meta }),
    );
    expect(
      canUpgradeMemoryIndexProviderKey(state, meta, [
        { provider: provider.id, model: provider.model, providerKey: "current" },
        { provider: provider.id, ...alias },
      ]),
    ).toBe(eligible);
  });

  it("automatically upgrades raw EmbeddingGemma indexes before checking the changed cache key", () => {
    expect(
      identity({
        meta: createMeta({ model: "embeddinggemma", providerKey: "raw-inputs" }),
        provider: { id: "openai", model: "embeddinggemma" },
      }),
    ).toEqual({
      status: "mismatched",
      reason: "index embedding input format changed",
      code: "embedding_input_format",
      owner: "openclaw",
      versionOrder: "older",
      lexicalCompatible: true,
    });
  });

  it("upgrades opaque aliases using their provider's canonical model format", () => {
    const params = createIdentityParams({
      meta: createMeta({ model: "/cache/opaque.gguf", providerKey: "raw-inputs" }),
      provider: { id: "openai", model: "embeddinggemma" },
      providerAliases: [{ model: "/cache/opaque.gguf", providerKey: "prefixed-inputs" }],
    });
    expect(resolveMemoryIndexIdentityState(params)).toMatchObject({
      code: "embedding_input_format",
      owner: "openclaw",
      versionOrder: "older",
      lexicalCompatible: true,
    });
    expect(
      resolveMemoryIndexIdentityState({
        ...params,
        meta: createMeta({
          model: "/cache/opaque.gguf",
          providerKey: "prefixed-inputs",
          embeddingInputFormatVersion: 1,
        }),
      }),
    ).toEqual({ status: "valid" });
  });

  it("keeps a model switch configuration-owned after an embedding format upgrade", () => {
    expect(
      identity({
        meta: createMeta({ model: "embeddinggemma", embeddingInputFormatVersion: 1 }),
      }),
    ).toMatchObject({ status: "mismatched", code: "model", owner: "configuration" });
    expect(identity()).toEqual({ status: "valid" });
  });

  it("does not serve a changed corpus while an embedding format rebuild is pending", () => {
    const state = identity({
      meta: createMeta({ model: "embeddinggemma", scopeHash: "old-corpus" }),
      provider: { id: "openai", model: "embeddinggemma" },
    });
    expect(state).toMatchObject({ code: "embedding_input_format", owner: "openclaw" });
    expect(state).not.toHaveProperty("lexicalCompatible", true);
  });

  it("preserves newer embedding formats even when the chunker is older", () => {
    expect(
      identity({
        meta: createMeta({
          model: "embeddinggemma",
          embeddingInputFormatVersion: 2,
          chunkingVersion: MEMORY_CHUNKING_VERSION - 1,
        }),
      }),
    ).toMatchObject({ code: "embedding_input_format", versionOrder: "newer" });
  });

  it("excludes raw-input cache identities for every alias without invalidating other models", () => {
    const provider = { id: "local", model: "embeddinggemma" };
    const alias = { model: "/cache/renamed.gguf", cacheKeyData: { source: "cached-model" } };
    const identities = resolveMemoryIndexProviderIdentities({ provider, aliases: [alias] });
    expect(identities[0]?.providerKey).not.toBe(
      hashText(JSON.stringify({ provider: "local", model: "embeddinggemma" })),
    );
    expect(identities[1]?.providerKey).not.toBe(hashText(JSON.stringify(alias.cacheKeyData)));
    expect(
      resolveMemoryIndexProviderIdentities({
        provider,
        aliases: [alias],
        documentPrefix: "title: none | text: ",
      }),
    ).not.toEqual(identities);
    expect(
      resolveMemoryIndexProviderIdentities({ provider, aliases: [alias], documentPrefix: "" }),
    ).not.toEqual(identities);
    expect(
      resolveMemoryIndexProviderIdentities({
        provider,
        cacheKeyData: { embeddingInputFormatVersion: 1 },
      }),
    ).not.toEqual(
      resolveMemoryIndexProviderIdentities({
        provider,
        cacheKeyData: { embeddingInputFormatVersion: 2 },
      }),
    );
    expect(
      resolveMemoryIndexProviderIdentities({ provider: { id: "local", model: "other" } }),
    ).toMatchObject([
      { providerKey: hashText(JSON.stringify({ provider: "local", model: "other" })) },
    ]);
    expect(
      resolveMemoryIndexProviderIdentities({
        provider: { id: "local", model: "other" },
        documentPrefix: "",
      }),
    ).not.toEqual(
      resolveMemoryIndexProviderIdentities({ provider: { id: "local", model: "other" } }),
    );
  });
  it("invalidates indexes with missing provenance version as OpenClaw-owned", () => {
    expect(identity({ meta: createMeta({ provenanceVersion: undefined }) })).toEqual({
      status: "mismatched",
      reason: "index provenance classifier changed",
      code: "provenance_version",
      owner: "openclaw",
      versionOrder: "older",
    });
  });

  it.each([undefined, MEMORY_CHUNKING_VERSION - 1])(
    "invalidates indexes with missing or previous chunking version %s",
    (chunkingVersion) => {
      expect(identity({ meta: createMeta({ chunkingVersion }) })).toEqual({
        status: "mismatched",
        reason: "index chunking implementation changed",
        code: "chunking_version",
        owner: "openclaw",
        versionOrder: "older",
        chunkingVersionOnly: true,
      });
    },
  );

  it("classifies missing metadata as OpenClaw-owned", () => {
    expect(identity({ meta: null })).toEqual({
      status: "missing",
      reason: "index metadata is missing",
      code: "metadata_missing",
      owner: "openclaw",
    });
  });

  it.each([
    { name: "chunk settings", params: { chunkTokens: 3999 }, code: "chunking" },
    { name: "FTS tokenizer", params: { ftsTokenizer: "porter" }, code: "fts_tokenizer" },
  ])("classifies changed $name as configuration-owned", ({ params, code }) => {
    expect(identity(params)).toMatchObject({
      status: "mismatched",
      code,
      owner: "configuration",
    });
    const mixed = createIdentityParams({
      ...params,
      configuredSources: ["memory", "sessions"],
      configuredScopeHash: "added-folder",
    });
    const state = resolveMemoryIndexIdentityState(mixed);
    expect(canRepairIndexConfiguration(state, mixed.meta)).toBe(false);
  });

  it("retains the primary provider identity when its model is empty", () => {
    expect(
      resolveMemoryIndexProviderIdentities({
        provider: { id: "empty-model-provider", model: "" },
      }),
    ).toMatchObject([{ provider: "empty-model-provider", model: "" }]);
  });

  it("returns a mismatch reason when provider identity changes", () => {
    expect(
      identity({
        provider: { id: "ollama", model: "mock-embed-v1" },
        providerKey: "provider-key-ollama",
      }),
    ).toEqual({
      status: "mismatched",
      reason: "index was built for provider openai, expected ollama",
      code: "provider",
      owner: "configuration",
    });
  });

  it("can defer provider key comparison until provider initialization", () => {
    expect(
      identity({
        providerKey: undefined,
        providerKeyKnown: false,
      }),
    ).toEqual({ status: "valid" });
  });

  it("defers only model and key checks when the configured model is unknown", () => {
    const params = createIdentityParams({ provider: { id: "openai" }, providerKey: undefined });
    expect(resolveMemoryIndexIdentityState(params)).toEqual({ status: "valid" });
    expect(resolveMemoryIndexIdentityState({ ...params, provider: { id: "other" } })).toEqual({
      status: "mismatched",
      reason: "index was built for provider openai, expected other",
      code: "provider",
      owner: "configuration",
    });
    expect(resolveMemoryIndexIdentityState({ ...params, configuredScopeHash: "other" })).toEqual({
      status: "mismatched",
      reason: "index scope changed",
      code: "scope",
      owner: "configuration",
      scopeOnly: true,
    });
    expect(resolveMemoryIndexIdentityState({ ...params, vectorReady: true })).toEqual({
      status: "mismatched",
      reason: "index vector dimensions are missing",
      code: "vector_dims",
      owner: "configuration",
    });
  });

  it("keeps model identity strict when paths share a basename", () => {
    const indexedModel = "/models/default/model.gguf";
    const currentModel = "/models/custom/model.gguf";

    expect(
      identity({
        provider: { id: "local", model: currentModel },
        providerKey: "provider-key-current",
        meta: createMeta({
          provider: "local",
          model: indexedModel,
          providerKey: "provider-key-indexed",
          vectorDims: 768,
        }),
        vectorReady: true,
      }),
    ).toEqual({
      status: "mismatched",
      reason: `index was built for model ${indexedModel}, expected ${currentModel}`,
      code: "model",
      owner: "configuration",
    });
  });

  it("accepts only provider-declared model and provider-key alias pairs", () => {
    const alias = { model: "/models/default/model.gguf", providerKey: "provider-key-alias" };
    const params = createIdentityParams({
      provider: { id: "local", model: "hf:owner/default/model.gguf" },
      providerKey: "provider-key-current",
      providerAliases: [alias],
      meta: createMeta({ provider: "local", ...alias }),
    });

    expect(resolveMemoryIndexIdentityState(params)).toEqual({ status: "valid" });

    expect(
      resolveMemoryIndexIdentityState({
        ...params,
        meta: createMeta({ provider: "local", ...alias, providerKey: "provider-key-arbitrary" }),
      }),
    ).toEqual({
      status: "mismatched",
      reason: "index provider settings changed",
      code: "provider_settings",
      owner: "configuration",
    });
  });

  it("repairs known vector width drift only for the selected provider identity", () => {
    const provider = { id: "openai", model: "mock-embed-v1", dimensions: 256 };
    const meta = createMeta({ vectorDims: 1024 });
    const mismatch = identity({ provider, meta });
    expect(mismatch).toMatchObject({ status: "mismatched", code: "vector_dims" });
    expect(canRepairIndexConfiguration(mismatch, meta)).toBe(true);
    expect(identity({ provider, meta, hasIndexedChunks: false })).toEqual({ status: "valid" });
    expect(identity({ provider, meta, providerKeyKnown: false })).toEqual({ status: "valid" });
    const changed = identity({ provider, meta, providerKey: "other" });
    expect(changed).toMatchObject({ code: "provider_settings" });
    expect(canRepairIndexConfiguration(changed, meta)).toBe(false);
    const missing = createMeta();
    const unknown = identity({ provider, meta: missing, vectorReady: true });
    expect(unknown).toMatchObject({ code: "vector_dims" });
    expect(canRepairIndexConfiguration(unknown, missing)).toBe(false);
  });

  it("does not mark identity dirty for vector dimensions before chunks exist", () => {
    expect(
      identity({
        vectorReady: true,
        hasIndexedChunks: false,
        meta: createMeta({ vectorDims: undefined }),
      }),
    ).toEqual({ status: "valid" });
  });

  it("marks identity dirty when extraPaths change", () => {
    const firstScopeHash = scope(["/tmp/workspace/a"]);
    const secondScopeHash = scope(["/tmp/workspace/b"]);

    expect(
      identity({
        meta: createMeta({ scopeHash: firstScopeHash }),
        configuredScopeHash: secondScopeHash,
      }),
    ).toMatchObject({ status: "mismatched", code: "scope", scopeOnly: true });
    expect(
      identity({
        meta: createMeta({ scopeHash: firstScopeHash, chunkTokens: 1 }),
        configuredScopeHash: secondScopeHash,
      }),
    ).not.toHaveProperty("scopeOnly");
  });

  it("keeps the default scope and invalidates it only for opted-in exclusions", () => {
    const base = {
      workspaceDir: "/tmp/workspace",
      extraPaths: [] as string[],
      multimodal: { enabled: false, modalities: [], maxFileBytes: 20 * 1024 * 1024 },
    };
    const original = resolveConfiguredScopeHash(base);
    expect(resolveConfiguredScopeHash({ ...base, excludePaths: [] })).toBe(original);
    const excluded = resolveConfiguredScopeHash({
      ...base,
      excludePaths: ["memory/dreaming/**"],
    });
    expect(excluded).not.toBe(original);
    expect(
      resolveMemoryIndexIdentityState(
        createIdentityParams({
          meta: createMeta({ scopeHash: original }),
          configuredScopeHash: excluded,
        }),
      ),
    ).toMatchObject({ status: "mismatched", code: "scope", owner: "configuration" });
  });

  it("includes extra path patterns in stable scope identity", () => {
    const paths = [
      { path: "notes", pattern: "runbooks/**/*.md" },
      { path: "notes", pattern: "decisions/**/*.md" },
    ];
    const firstScopeHash = scope(paths);
    const reorderedScopeHash = scope(paths.toReversed());
    const changedScopeHash = scope([{ path: "notes", pattern: "archive/**/*.md" }]);

    expect(reorderedScopeHash).toBe(firstScopeHash);
    expect(changedScopeHash).not.toBe(firstScopeHash);
    expect(scope(["notes"])).toBe(scope([{ path: "notes" }]));
    expect(
      identity({
        meta: createMeta({ scopeHash: firstScopeHash }),
        configuredScopeHash: changedScopeHash,
      }).status !== "valid",
    ).toBe(true);
  });

  it("keeps extra path scope hashes in persisted code-unit order", () => {
    const paths = [
      { path: "notes/备", pattern: "reference/**/*.md" },
      { path: "notes/阿", pattern: "reference/**/*.md" },
    ];

    const persistedScopeHash = "64b0edd0082f34c4531b871e3fb2bc509ae1d6a7b37fa053afb5ec92a5906ee2";

    expect(scope(paths)).toBe(persistedScopeHash);
    expect(scope(paths.toReversed())).toBe(persistedScopeHash);
  });

  it("orders distinct Unicode path spellings independently of input order", () => {
    const composed = { path: "notes/é", pattern: "reference/**/*.md" };
    const decomposed = { path: "notes/e\u0301", pattern: "reference/**/*.md" };

    expect(scope([composed, decomposed])).toBe(scope([decomposed, composed]));
    expect(scope([composed, decomposed])).not.toBe(scope([composed]));
  });

  it("keeps scope identity stable when only extra-path recency policy changes", () => {
    expect(scope([{ path: "reference", pattern: "**/*.md", evergreen: true }])).toBe(
      scope([{ path: "reference", pattern: "**/*.md" }]),
    );
  });

  it("can add sessions to notes but cannot reuse notes for a sessions-only index", () => {
    expect(identity({ configuredSources: ["memory", "sessions"] })).toEqual({ status: "valid" });
    expect(identity({ configuredSources: ["sessions"] })).toMatchObject({
      status: "mismatched",
      code: "sources",
      owner: "configuration",
    });
  });

  it.each([
    { sources: ["memory", "sessions"], hasIndexedSessions: false, rebuilds: true },
    { sources: ["memory"], hasIndexedSessions: true, rebuilds: false },
    { sources: ["memory", "sessions"], hasIndexedSessions: true, rebuilds: false },
  ] as const)(
    "rebuilds for chats only unless the index holds chats (saved $sources, chats indexed: $hasIndexedSessions)",
    ({ sources, hasIndexedSessions, rebuilds }) => {
      const params = createIdentityParams({
        meta: createMeta({ sources: [...sources] }),
        configuredSources: ["sessions"],
        hasIndexedSessions,
      });
      const state = resolveMemoryIndexIdentityState(params);
      expect(state).toMatchObject({ status: "mismatched", code: "sources" });
      expect(canRepairIndexConfiguration(state, params.meta)).toBe(rebuilds);
    },
  );

  it("marks identity dirty when multimodal settings change", () => {
    const firstScopeHash = scope(["/tmp/workspace/media"]);
    const secondScopeHash = scope(["/tmp/workspace/media"], {
      ...defaultMultimodal,
      enabled: true,
      modalities: ["image"],
    });

    expect(
      identity({
        meta: createMeta({ scopeHash: firstScopeHash }),
        configuredScopeHash: secondScopeHash,
      }),
    ).toMatchObject({ status: "mismatched", code: "scope", owner: "configuration" });
  });

  it("keeps older indexes with missing sources compatible with memory-only config", () => {
    expect(
      identity({
        meta: createMeta({ sources: undefined }),
        configuredSources: resolveConfiguredSourcesForMeta(new Set(["memory"])),
      }).status !== "valid",
    ).toBe(false);
  });

  it("falls back to fts-only for a whitespace-only model", () => {
    expect(
      identity({
        provider: { id: "openai", model: "  " },
        meta: createMeta({ model: "fts-only" }),
      }),
    ).toEqual({ status: "valid" });
  });

  it("reports mismatch when empty-string expected model is compared to a non-fts index", () => {
    const state = identity({
      provider: { id: "openai", model: "" },
      meta: createMeta({ model: "text-embedding-3-small" }),
    });
    expect(state.status).toBe("mismatched");
    if (state.status === "mismatched") {
      expect(state.reason).toContain("expected fts-only");
    }
  });
  it.each<Partial<MemoryIndexMeta>>([
    { sources: ["sessions"] },
    { scopeHash: "different-corpus" },
    { chunkTokens: 999 },
    { chunkOverlap: 999 },
    { ftsTokenizer: "porter" },
    { provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION - 1 },
    { provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION + 1 },
    { chunkingVersion: MEMORY_CHUNKING_VERSION + 1 },
  ])("never marks incompatible or newer indexes as lexical-compatible: %j", (change) => {
    const state = identity({
      meta: createMeta({ chunkingVersion: MEMORY_CHUNKING_VERSION - 1, ...change }),
    });
    expect(state.status).toBe("mismatched");
    expect(state).not.toHaveProperty("chunkingVersionOnly", true);
  });
});
