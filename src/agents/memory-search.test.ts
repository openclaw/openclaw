import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveRememberAcrossConversations } from "../memory-host-sdk/host/config-utils.js";
import {
  clearEmbeddingProviders,
  registerEmbeddingProvider,
} from "../plugins/embedding-providers.js";
import type { MemoryEmbeddingProviderAdapter } from "../plugins/registry-contribution-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  SecretSurfaceUnavailableError,
  setActiveDegradedSecretOwners,
} from "../secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../secrets/runtime-memory-secret-owner.js";
import {
  resolveMemorySearchConfig,
  resolveMemorySearchConfigForProvider,
  resolveMemorySearchSyncConfig,
} from "./memory-search.js";

type Search = NonNullable<OpenClawConfig["memory"]>["search"];
const multimodalSearch = (overrides: Search = {}): Search => ({
  provider: "gemini",
  model: "gemini-embedding-2-preview",
  multimodal: { enabled: true, modalities: ["image"] },
  ...overrides,
});
const asConfig = (cfg: OpenClawConfig): OpenClawConfig => ({
  ...cfg,
  plugins: cfg.plugins ?? { enabled: false },
});

function registerBaseMemoryEmbeddingProviders(options?: { includeGemini?: boolean }): void {
  for (const [id, defaultModel] of [
    ["openai", "text-embedding-3-small"],
    ["ollama", "nomic-embed-text"],
  ] as const) {
    registerEmbeddingProvider({
      id,
      defaultModel,
      transport: "remote",
      create: async () => ({ provider: null }),
    });
  }
  if (options?.includeGemini !== false) {
    const adapter: MemoryEmbeddingProviderAdapter = {
      id: "gemini",
      defaultModel: "gemini-embedding-001",
      transport: "remote",
      mediaModalities: ({ model }) =>
        model
          .trim()
          .replace(/^models\//, "")
          .replace(/^(gemini|google)\//, "") === "gemini-embedding-2-preview"
          ? ["image", "audio"]
          : [],
      create: async () => ({ provider: null }),
    };
    registerEmbeddingProvider(adapter);
  }
}

describe("memory search config", () => {
  beforeEach(({ onTestFinished }) => {
    const previous = captureActivePluginRegistrySnapshot();
    onTestFinished(() => {
      rollbackStagedPluginRegistry(previous);
    });
    stageActivePluginRegistry(createEmptyPluginRegistry(), null, "default");
    registerBaseMemoryEmbeddingProviders();
  });

  afterEach(() => setActiveDegradedSecretOwners([]));

  function searchConfig(search: Search, overrides?: Search, agentId = "main"): OpenClawConfig {
    return asConfig({
      memory: { search },
      ...(overrides && {
        agents: { defaults: {}, entries: { [agentId]: { memory: { search: overrides } } } },
      }),
    });
  }

  const resolve = (...args: Parameters<typeof searchConfig>) =>
    resolveMemorySearchConfig(searchConfig(...args), args[2] ?? "main");

  it("returns null when disabled", () => {
    expect(resolve({ enabled: true }, { enabled: false })).toBeNull();
  });

  it("throws the typed unavailable error only for the degraded agent owner", () => {
    const cfg = asConfig({
      agents: { entries: { cold: {}, healthy: {} } },
    });
    setActiveDegradedSecretOwners([
      {
        ownerKind: "capability",
        ownerId: runtimeMemorySecretOwnerId("cold"),
        state: "unavailable",
        paths: ["memory.search.remote.apiKey"],
        refKeys: ["env:default:MISSING_MEMORY_KEY"],
        reason: "secret reference was not found",
      },
    ]);

    expect(() => resolveMemorySearchConfig(cfg, "cold")).toThrow(SecretSurfaceUnavailableError);
    expect(resolveMemorySearchConfig(cfg, "healthy")?.enabled).toBe(true);
  });

  it("returns null sync config when disabled", () => {
    expect(
      resolveMemorySearchSyncConfig(searchConfig({ enabled: true }, { enabled: false }), "main"),
    ).toBeNull();
  });

  it.each([
    {
      name: "unset with main scope and a binding override",
      cfg: {
        session: { dmScope: "main" },
        bindings: [
          {
            agentId: "main",
            match: { channel: "telegram" },
            session: { dmScope: "per-peer" },
          },
        ],
      },
      expected: false,
    },
    {
      name: "explicit true with per-peer scope",
      cfg: {
        session: { dmScope: "per-peer" },
        memory: { search: { rememberAcrossConversations: true } },
      },
      expected: true,
    },
  ])("resolves remember-across-conversations for $name", ({ cfg, expected }) => {
    expect(resolveRememberAcrossConversations(asConfig(cfg as OpenClawConfig), "main")).toBe(
      expected,
    );
  });

  it("keeps cross-conversation recall off by default for isolated DMs", () => {
    const resolved = resolveMemorySearchConfig(
      asConfig({ session: { dmScope: "per-channel-peer" } }),
      "main",
    );

    expect(resolved).toMatchObject({
      rememberAcrossConversations: false,
      experimental: { sessionMemory: false },
      sources: ["memory"],
    });
  });

  it.each<[string, Search, Search, Record<string, unknown>]>([
    [
      "agent transcript opt-in",
      {},
      { rememberAcrossConversations: true, sources: ["sessions"] },
      { sources: ["sessions"], searchSources: ["sessions"] },
    ],
    [
      "mixed-case auto provider",
      { provider: "Auto" },
      undefined,
      { provider: "openai", model: "text-embedding-3-small" },
    ],
    [
      "mixed-case none provider and fallback",
      { provider: "None", fallback: "NoNe" },
      undefined,
      { provider: "none", fallback: "none" },
    ],
    [
      "agent mixed-case none override",
      { provider: "openai" },
      { provider: "NoNe" },
      { provider: "none" },
    ],
    [
      "input type overrides",
      { provider: "openai", inputType: "passage", queryInputType: "query" },
      { documentInputType: "document" },
      { inputType: "passage", queryInputType: "query", documentInputType: "document" },
    ],
    [
      "literal query instruction inheritance",
      { queryInstruction: "search_query: " },
      undefined,
      { queryInstruction: "search_query: " },
    ],
    [
      "literal query instruction override",
      { queryInstruction: "search_query: " },
      { queryInstruction: "Instruct: Retrieve notes\nQuery: " },
      { queryInstruction: "Instruct: Retrieve notes\nQuery: " },
    ],
    [
      "empty query instruction suppresses inheritance",
      { queryInstruction: "search_query: " },
      { queryInstruction: "" },
      { queryInstruction: undefined },
    ],
    [
      "literal input format inheritance",
      { inputFormat: { query: "query: ", document: "passage: " } },
      undefined,
      { inputFormat: { query: "query: ", document: "passage: " } },
    ],
    [
      "complete input format override",
      { inputFormat: { query: "query: ", document: "passage: " } },
      { inputFormat: { query: "Instruct: Retrieve notes\nQuery: ", document: "" } },
      { inputFormat: { query: "Instruct: Retrieve notes\nQuery: ", document: "" } },
    ],
    [
      "empty prefixes override inherited format",
      { inputFormat: { query: "query: ", document: "passage: " } },
      { inputFormat: { query: "", document: "" } },
      { inputFormat: { query: "", document: "" } },
    ],
    [
      "session source exclusion",
      { provider: "openai", sources: ["memory", "sessions"] },
      { rememberAcrossConversations: false },
      { sources: ["memory"], sessionSourceExcluded: true },
    ],
  ])("resolves %s", (_name, defaults, overrides, expected) => {
    expect(resolve(defaults, overrides, "personal")).toMatchObject(expected);
  });

  it("resolves providers from the generic embedding provider registry", () => {
    registerEmbeddingProvider({
      id: "Tenant",
      defaultModel: "local-gguf-default",
      transport: "local",
      create: async () => ({ provider: null }),
    });

    expect(resolve({ provider: "Tenant", fallback: "FallbackTenant" })).toMatchObject({
      provider: "Tenant",
      fallback: "FallbackTenant",
      model: "local-gguf-default",
      remote: undefined,
    });
  });

  it("skips multimodal provider discovery for provider-none", () => {
    const resolved = resolveMemorySearchConfig(
      asConfig({
        plugins: { enabled: true },
        memory: {
          search: { provider: "none", multimodal: { enabled: true, modalities: ["image"] } },
        },
      }),
      "main",
    );

    expect(resolved).toMatchObject({ provider: "none", multimodal: { modalities: ["image"] } });
  });

  it("keeps resolved defaults isolated across calls and sync-only consumers", () => {
    const cfg = searchConfig({ provider: "openai" });
    const resolved = resolveMemorySearchConfig(cfg, "main")!;
    const expected = structuredClone(resolved);
    expect(resolved.cache).toStrictEqual({ enabled: true, maxEntries: 50_000 });

    resolved.chunking.tokens = 1;
    resolved.chunking.overlap = 0;
    resolved.sync.watch = false;
    resolved.sync.sessions.deltaBytes = 0;
    resolved.query.hybrid.vectorWeight = 0;
    resolved.query.hybrid.mmr.lambda = 0;
    resolved.query.hybrid.temporalDecay.halfLifeDays = 1;
    resolved.cache.enabled = false;

    expect(resolveMemorySearchConfig(cfg, "main")).toStrictEqual(expected);
    expect(resolveMemorySearchSyncConfig(cfg, "main")).toStrictEqual(expected.sync);
  });

  it.each<[string, Search, Search, string, number | undefined]>([
    [
      "a different provider uses its own model and dimensions",
      { provider: "openai", model: "text-embedding-3-small", outputDimensionality: 1536 },
      { provider: "ollama" },
      "nomic-embed-text",
      undefined,
    ],
    [
      "explicit model and dimensions override a different provider",
      { provider: "openai", model: "text-embedding-3-small", outputDimensionality: 1536 },
      { provider: "ollama", model: "mxbai-embed-large", outputDimensionality: 512 },
      "mxbai-embed-large",
      512,
    ],
    [
      "an empty override inherits the configured model and dimensions",
      { provider: "openai", model: "text-embedding-3-large", outputDimensionality: 1024 },
      {},
      "text-embedding-3-large",
      1024,
    ],
    [
      "the same explicit provider inherits the configured model and dimensions",
      { provider: "openai", model: "text-embedding-3-large", outputDimensionality: 1024 },
      { provider: "openai" },
      "text-embedding-3-large",
      1024,
    ],
  ])("resolves provider-specific defaults: %s", (_name, defaults, overrides, model, dimensions) => {
    expect(resolve(defaults, overrides)).toMatchObject({ model, outputDimensionality: dimensions });
  });

  it("does not inherit another provider's input labels or model prefixes", () => {
    expect(
      resolve(
        {
          provider: "openai-compatible",
          inputType: "retrieval",
          queryInputType: "query",
          documentInputType: "passage",
          queryInstruction: "search_query: ",
          inputFormat: { query: "query: ", document: "passage: " },
        },
        { provider: "ollama" },
      ),
    ).toMatchObject({
      inputType: undefined,
      queryInputType: undefined,
      documentInputType: undefined,
      queryInstruction: undefined,
      inputFormat: undefined,
    });
  });

  it("keeps explicit input labels and model prefixes when switching providers", () => {
    expect(
      resolve(
        {
          provider: "ollama",
          inputType: "old-task",
          queryInputType: "old-query",
          documentInputType: "old-document",
          queryInstruction: "old: ",
          inputFormat: { query: "old: ", document: "old: " },
        },
        {
          provider: "openai-compatible",
          inputType: "retrieval",
          queryInputType: "query",
          documentInputType: "passage",
          queryInstruction: "search_query: ",
          inputFormat: { query: "query: ", document: "passage: " },
        },
      ),
    ).toMatchObject({
      inputType: "retrieval",
      queryInputType: "query",
      documentInputType: "passage",
      queryInstruction: "search_query: ",
      inputFormat: { query: "query: ", document: "passage: " },
    });
  });

  it("merges defaults and overrides", () => {
    const resolved = resolve(
      {
        provider: "openai",
        model: "text-embedding-3-small",
        store: { vector: { extensionPath: "/opt/sqlite-vec.dylib" } },
        query: { maxResults: 4, minScore: 0.2 },
      },
      { query: { maxResults: 8 } },
    );
    expect(resolved).toMatchObject({
      provider: "openai",
      model: "text-embedding-3-small",
      query: { maxResults: 8, minScore: 0.2 },
      store: { vector: { enabled: true, extensionPath: "/opt/sqlite-vec.dylib" } },
    });
    expect(resolved?.query.hybrid.mmr).toEqual({ enabled: true, lambda: 0.7 });
  });

  it("merges extra memory paths from defaults and overrides", () => {
    const resolved = resolve(
      {
        extraPaths: [
          "/shared/notes",
          " docs ",
          { path: "../team-notes", pattern: "runbooks/**/*.md" },
        ],
        excludePaths: [" ./memory/dreaming/ ", "  ", "/archive/**"],
      },
      {
        extraPaths: [
          "/shared/notes",
          { path: "../team-notes", pattern: "runbooks/**/*.md" },
          { path: "../team-notes", pattern: "decisions/**/*.md" },
        ],
        excludePaths: ["memory/dreaming/**", "notes\\old\\"],
      },
    );
    expect(resolved?.extraPaths).toEqual([
      "/shared/notes",
      "docs",
      { path: "../team-notes", pattern: "runbooks/**/*.md" },
      { path: "../team-notes", pattern: "decisions/**/*.md" },
    ]);
    expect(resolved?.excludePaths).toEqual(["memory/dreaming/**", "archive/**", "notes/old/**"]);
  });

  it("normalizes multimodal settings", () => {
    const resolved = resolve(
      multimodalSearch({
        multimodal: {
          enabled: true,
          modalities: ["all"],
          maxFileBytes: 8192,
        },
      }),
    );
    expect(resolved?.multimodal).toEqual({
      enabled: true,
      modalities: ["image", "audio"],
      maxFileBytes: 8192,
    });
  });

  it.each(["gemini-embedding-2-preview", "gemini-embedding-001"])(
    "rejects a fallback with configured media even if %s skips them",
    (model) => {
      expect(() =>
        resolve(
          multimodalSearch({
            model,
            fallback: "openai",
            multimodal: { enabled: true, allowPartial: true, modalities: ["image"] },
          }),
        ),
      ).toThrow(/memory\.search\.multimodal does not support memory\.search\.fallback/);
    },
  );

  it.each<[string, Search, string[], string[]]>([
    [
      "a text-only model",
      { provider: "openai", model: "text-embedding-3-small" },
      [],
      ["image", "audio"],
    ],
    ["an image-only model", { provider: "vision", model: "vision-embed" }, ["image"], ["audio"]],
    [
      "a plugin with the deprecated boolean",
      { provider: "legacy", model: "eg2" },
      ["image", "audio"],
      [],
    ],
  ])("indexes only the media %s embeds", (_name, overrides, modalities, skippedModalities) => {
    registerEmbeddingProvider({
      id: "vision",
      transport: "remote",
      mediaModalities: () => ["image"],
      create: async () => ({ provider: null }),
    });
    const legacy: MemoryEmbeddingProviderAdapter = {
      id: "legacy",
      transport: "remote",
      supportsMultimodalEmbeddings: () => true,
      create: async () => ({ provider: null }),
    };
    registerEmbeddingProvider(legacy);
    const resolved = resolve(
      multimodalSearch({
        ...overrides,
        multimodal: {
          enabled: true,
          allowPartial: skippedModalities.length > 0,
          modalities: ["all"],
        },
      }),
    );
    expect(resolved?.multimodal).toEqual({
      enabled: true,
      modalities,
      maxFileBytes: 10 * 1024 * 1024,
      ...(skippedModalities.length ? { skippedModalities } : {}),
    });
  });

  it("accepts Gemini multimodal memory even when the runtime registry has not registered Gemini yet", () => {
    clearEmbeddingProviders();
    registerBaseMemoryEmbeddingProviders({ includeGemini: false });
    const resolved = resolve(multimodalSearch());
    expect(resolved?.provider).toBe("gemini");
    expect(resolved?.multimodal).toEqual({
      enabled: true,
      modalities: ["image"],
      maxFileBytes: 10 * 1024 * 1024,
    });
  });

  it("preserves SecretRef remote apiKey when merging defaults with agent overrides", () => {
    const resolved = resolve(
      {
        provider: "openai",
        remote: {
          apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" }, // pragma: allowlist secret
          headers: { "X-Default": "on" },
        },
      },
      { remote: { baseUrl: "https://agent.example/v1" } },
    );

    expect(resolved?.remote).toEqual({
      baseUrl: "https://agent.example/v1",
      apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
      headers: { "X-Default": "on" },
      batch: {
        enabled: false,
        wait: true,
        concurrency: 2,
        pollIntervalMs: 2000,
        timeoutMinutes: 60,
      },
    });
  });

  it("resolves a requested custom provider route when the configured provider entry matches", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "Embedding",
          model: "bge-m3",
          outputDimensionality: 4,
          remote: { baseUrl: "https://agent.example/v1", apiKey: "agent-owner-key" },
        },
      },
      models: {
        providers: {
          Embedding: {
            api: "openai-completions",
            baseUrl: "https://agent.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toMatchObject({
      provider: "Embedding",
      model: "bge-m3",
      outputDimensionality: 4,
      remote: { baseUrl: "https://agent.example/v1", apiKey: "agent-owner-key" },
    });
  });

  it("keeps a configured Ollama mapping ahead of the canonical core spelling", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "OpenAI-Compatible",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfig(cfg, "main")?.model).toBe("nomic-embed-text");
    expect(resolveMemorySearchConfigForProvider(cfg, "main", "OpenAI-Compatible")).toBeNull();
  });

  it("keeps inherited memory media policy out of provider-only text embeddings", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          outputDimensionality: 4,
          remote: { baseUrl: "https://agent.example/v1", apiKey: "agent-owner-key" },
          multimodal: { enabled: true, modalities: ["image"], allowPartial: false },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://agent.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toMatchObject({
      provider: "embedding",
      model: "bge-m3",
      outputDimensionality: 4,
      remote: { baseUrl: "https://agent.example/v1", apiKey: "agent-owner-key" },
      multimodal: { enabled: true, modalities: ["image"] },
    });
  });

  it("does not consult a saved Memory fallback for provider-only request fields", () => {
    let fallbackTransportReads = 0;
    const fallbackAdapter: MemoryEmbeddingProviderAdapter = {
      id: "provider-only-fallback",
      defaultModel: "fallback-model",
      create: async () => ({ provider: null }),
    };
    Object.defineProperty(fallbackAdapter, "transport", {
      get() {
        fallbackTransportReads += 1;
        return "remote";
      },
    });
    registerEmbeddingProvider(fallbackAdapter);
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          fallback: "provider-only-fallback",
          outputDimensionality: 4,
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: { search: { provider: "embedding", model: "bge-m3" } },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://embedding.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toMatchObject({
      provider: "embedding",
      model: "bge-m3",
      outputDimensionality: 4,
      fallback: "none",
    });
    expect(fallbackTransportReads).toBe(0);
  });

  it("does not borrow memory credentials when case-distinct provider entries disagree", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "Embedding",
          model: "bge-m3",
          remote: { baseUrl: "https://b.example/v1", apiKey: "b-owner-key" },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://a.example/v1",
            models: [],
          },
          Embedding: {
            api: "openai-completions",
            baseUrl: "https://b.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toBeNull();
  });

  it.each([
    { defaultBaseUrl: "https://default.example/v1", overrideBaseUrl: "https://agent.example/v1" },
    { defaultBaseUrl: undefined, overrideBaseUrl: "https://agent.example/v1" },
  ])(
    "does not inherit default memory credentials when a requested provider route selects another endpoint: $defaultBaseUrl -> $overrideBaseUrl",
    ({ defaultBaseUrl, overrideBaseUrl }) => {
      const cfg = asConfig({
        memory: {
          search: {
            provider: "embedding",
            model: "bge-m3",
            remote: {
              baseUrl: defaultBaseUrl,
              apiKey: "shared-owner-key",
              headers: { Authorization: "Bearer shared-owner", "X-Default": "on" },
            },
          },
        },
        agents: {
          defaults: {},
          entries: {
            main: {
              memory: { search: { provider: "embedding", remote: { baseUrl: overrideBaseUrl } } },
            },
          },
        },
        models: {
          providers: {
            embedding: {
              api: "openai-completions",
              baseUrl: "https://provider.example/v1",
              models: [],
            },
          },
        },
      });

      const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
      expect(resolved?.remote?.baseUrl).toBe(overrideBaseUrl);
      expect(resolved?.remote?.apiKey).toBeUndefined();
      expect(resolved?.remote?.headers).toBeUndefined();
    },
  );

  it("preserves inherited memory credentials when a requested provider route repeats the provider base URL", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { baseUrl: "https://provider.example/v1/" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")?.remote).toMatchObject({
      baseUrl: "https://provider.example/v1/",
      apiKey: "shared-owner-key",
      headers: { "X-Default": "on" },
    });
  });

  it("preserves inherited memory credentials when a blank agent baseUrl falls back to the provider URL", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { baseUrl: "" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")?.remote).toMatchObject({
      baseUrl: "",
      apiKey: "shared-owner-key",
      headers: { "X-Default": "on" },
    });
  });

  it("keeps inherited memory credentials when final embedding URLs match after base URL normalization", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://provider.example/v1/?tenant=a",
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { baseUrl: "https://provider.example/v1?tenant=a" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1?tenant=a",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")?.remote).toMatchObject({
      baseUrl: "https://provider.example/v1?tenant=a",
      apiKey: "shared-owner-key",
      headers: { "X-Default": "on" },
    });
  });

  it("drops inherited memory credentials when a fragment and trailing query slash select different destinations", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://provider.example/v1?tenant=a/#fragment",
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { baseUrl: "https://provider.example/v1?tenant=a/" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote?.baseUrl).toBe("https://provider.example/v1?tenant=a/");
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("drops inherited memory credentials when final embedding tenant queries differ", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://provider.example/v1?tenant=a/",
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { baseUrl: "https://provider.example/v1?tenant=b" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote?.baseUrl).toBe("https://provider.example/v1?tenant=b");
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("normalizes an inherited qualified model with the saved route spelling", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "Embedding",
          model: "Embedding/bge-m3",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toMatchObject({
      provider: "Embedding",
      model: "bge-m3",
      outputDimensionality: 4,
    });
  });

  it("keeps the saved wire model when the requested provider differs only by case", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "Embedding/bge-m3",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "Embedding")).toMatchObject({
      provider: "embedding",
      model: "Embedding/Embedding/bge-m3",
      outputDimensionality: 4,
    });
  });

  it("keeps shared Memory credentials when the saved core provider differs only by case", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "OpenAI-Compatible",
          model: "OpenAI-Compatible/bge-m3",
          outputDimensionality: 4,
          remote: {
            baseUrl: "https://provider.example/v1",
            apiKey: "shared-memory-key",
            headers: { "X-Memory": "on" },
          },
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "openai-compatible")).toMatchObject({
      provider: "OpenAI-Compatible",
      model: "bge-m3",
      outputDimensionality: 4,
      remote: {
        baseUrl: "https://provider.example/v1",
        apiKey: "shared-memory-key",
        headers: { "X-Memory": "on" },
      },
    });
  });

  it("keeps a mixed-case shared core route off a separate provider without a Memory URL override", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "OpenAI-Compatible",
          model: "OpenAI-Compatible/bge-m3",
          outputDimensionality: 4,
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: { "X-Memory": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "box",
                model: "box-owned-model",
                outputDimensionality: 4,
              },
            },
          },
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://shared.example/v1",
            models: [],
          },
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            headers: { "X-Box": "on" },
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved).toMatchObject({
      provider: "box",
      model: "box-owned-model",
      outputDimensionality: 4,
    });
    expect(resolved?.remote?.baseUrl).toBeUndefined();
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("does not retain a saved Memory endpoint when the shared provider is none", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "none",
          remote: {
            baseUrl: "https://former-memory.example/v1",
            apiKey: "former-memory-key",
            headers: { "X-Former": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "box",
                model: "box-owned-model",
                outputDimensionality: 4,
              },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved).toMatchObject({
      provider: "box",
      model: "box-owned-model",
      outputDimensionality: 4,
    });
    expect(resolved?.remote?.baseUrl).toBeUndefined();
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("withholds inherited Azure credentials when a routing header changes api-version", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "embedding/bge-m3",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-azure-key",
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: {
                  headers: { "api-version": "2025-01-01-preview" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://resource.openai.azure.com/openai",
      headers: { "api-version": "2025-01-01-preview" },
    });
    expect(resolved?.remote?.apiKey).toBeUndefined();
  });

  it("retains inherited Azure credentials when provider and Memory headers select the same api-version", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "embedding/bge-m3",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-azure-key",
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: {
                  headers: { "api-version": "2025-01-01-preview" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            headers: { "API-Version": "2025-01-01-preview" },
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://resource.openai.azure.com/openai",
      apiKey: "shared-azure-key",
      headers: { "api-version": "2025-01-01-preview" },
    });
  });

  it("withholds inherited Azure credentials when a Memory header overrides the provider api-version", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "embedding/bge-m3",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-azure-key",
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: {
                  headers: { "API-Version": "2026-02-01-preview" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            headers: { "api-version": "2025-01-01-preview" },
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://resource.openai.azure.com/openai",
      headers: { "API-Version": "2026-02-01-preview" },
    });
    expect(resolved?.remote?.apiKey).toBeUndefined();
  });

  it("retains a shared native Azure route key when provider and selected request versions match", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-azure-key",
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://resource.openai.azure.com/openai",
            headers: { "api-version": "2025-01-01-preview" },
            models: [],
          },
          box: {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            headers: { "api-version": "2025-01-01-preview" },
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://resource.openai.azure.com/openai",
      apiKey: "shared-azure-key",
    });
  });

  it("withholds a shared native Azure route key when the selected request omits the source version", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-azure-key",
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://resource.openai.azure.com/openai",
            headers: { "api-version": "2025-01-01-preview" },
            models: [],
          },
          box: {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote?.baseUrl).toBe("https://resource.openai.azure.com/openai");
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("does not inherit saved Ollama route settings into an explicit canonical core provider", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "OpenAI-Compatible",
          model: "OpenAI-Compatible/nomic-embed-text",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "openai-compatible")).toBeNull();
  });

  it("does not inherit a historical Memory URL from a local saved adapter", () => {
    registerEmbeddingProvider({
      id: "local",
      defaultModel: "local-embedding-model",
      transport: "local",
      create: async () => ({ provider: null }),
    });
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "local",
          model: "local-model",
          remote: {
            baseUrl: "https://historical-memory.example/v1",
            apiKey: "historical-key",
            headers: { "X-Historical": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved).toMatchObject({ provider: "box", model: "box-owned-model" });
    expect(resolved?.remote?.baseUrl).toBeUndefined();
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("keeps the agent's saved Azure headers on a separate provider sharing the same base URL", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding-a",
          model: "embedding-a/model-a",
          remote: {
            baseUrl: "https://resource.openai.azure.com/openai",
            apiKey: "shared-router-key",
            headers: { "api-version": "2025-01-01-preview" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding-b",
                model: "embedding-b/model-b",
                remote: {
                  apiKey: "agent-key",
                  headers: { "api-version": "2026-02-01-preview" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          "embedding-a": {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            models: [],
          },
          "embedding-b": {
            api: "openai-completions",
            baseUrl: "https://resource.openai.azure.com/openai",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding-b");
    expect(resolved?.remote).toMatchObject({
      apiKey: "agent-key",
      headers: { "api-version": "2026-02-01-preview" },
    });
  });

  it("leaves a nested saved-provider prefix for the adapter to remove once", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "box",
          model: "box/box/embed",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "box")).toMatchObject({
      provider: "box",
      model: "box/box/embed",
      outputDimensionality: 4,
    });
  });

  it("normalizes a nested mixed-spelling saved model once across provider spellings", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "Embedding",
          model: "Embedding/embedding/bge-m3",
          outputDimensionality: 4,
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toMatchObject({
      provider: "Embedding",
      model: "embedding/embedding/bge-m3",
      outputDimensionality: 4,
    });
  });

  it("does not borrow memory settings for an explicit auto provider when OpenAI is configured as generic", () => {
    clearEmbeddingProviders();
    const cfg = asConfig({
      memory: {
        search: {
          provider: "openai",
          model: "text-embedding-3-large",
          outputDimensionality: 3072,
          remote: { baseUrl: "https://memory.example/v1", apiKey: "memory-key" },
        },
      },
      models: {
        providers: {
          openai: {
            api: "openai-completions",
            baseUrl: "https://generic-openai.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "auto")).toBeNull();
  });

  it("keeps destination-scoped credentials from a requested provider route override", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://default.example/v1",
            apiKey: "shared-owner-key",
            headers: { "X-Default": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: {
                  baseUrl: "https://agent.example/v1",
                  apiKey: "agent-owner-key",
                  headers: { "X-Agent": "on" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://agent.example/v1",
            models: [],
          },
        },
      },
    });

    expect(resolveMemorySearchConfigForProvider(cfg, "main", "embedding")?.remote).toMatchObject({
      baseUrl: "https://agent.example/v1",
      apiKey: "agent-owner-key",
      headers: { "X-Agent": "on" },
    });
  });

  it("does not merge global generic-provider defaults into a different requested generic route", () => {
    clearEmbeddingProviders();
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "gemini",
          model: "global-gemini-embed",
          outputDimensionality: 7,
          remote: {
            baseUrl: "https://global-gemini.example/v1",
            apiKey: "global-gemini-key",
            headers: { "X-Global": "gemini" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "google",
                model: "agent-google-embed",
                outputDimensionality: 5,
              },
            },
          },
        },
      },
      models: {
        providers: {
          google: {
            api: "openai-completions",
            baseUrl: "https://google.example/v1",
            models: [],
          },
          gemini: {
            api: "openai-completions",
            baseUrl: "https://gemini.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "google");
    expect(resolved).toMatchObject({
      provider: "google",
      model: "agent-google-embed",
      outputDimensionality: 5,
    });
    expect(resolved?.remote?.baseUrl).toBeUndefined();
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
    expect(cfg.memory?.search).toMatchObject({
      provider: "gemini",
      model: "global-gemini-embed",
      outputDimensionality: 7,
    });
  });

  it("withholds an agent's router-bound credentials when a separate provider route changes the destination", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "router",
          model: "router-model",
          remote: {
            baseUrl: "https://router.example/v1",
            apiKey: "router-owned-key",
            headers: { "X-Router": "owner" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "box",
                model: "box-owned-model",
                remote: {
                  apiKey: "agent-router-key",
                  headers: { "X-Agent": "router-bound" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          router: {
            api: "openai-completions",
            baseUrl: "https://router.example/v1",
            models: [],
          },
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const normal = resolveMemorySearchConfig(cfg, "main");
    expect(normal?.remote).toMatchObject({
      baseUrl: "https://router.example/v1",
      apiKey: "agent-router-key",
      headers: { "X-Agent": "router-bound" },
    });

    const providerOnly = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(providerOnly).toMatchObject({ provider: "box", model: "box-owned-model" });
    expect(providerOnly?.remote?.baseUrl).toBeUndefined();
    expect(providerOnly?.remote?.apiKey).toBeUndefined();
    expect(providerOnly?.remote?.headers).toBeUndefined();
  });

  it("does not merge case-distinct global provider defaults into the requested provider route", () => {
    const cfg = asConfig({
      memory: {
        search: {
          provider: "Embedding",
          model: "global-model",
          outputDimensionality: 7,
          remote: {
            baseUrl: "https://b.example/v1",
            apiKey: "b-owner-key",
            headers: { "X-B": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: { memory: { search: { provider: "embedding", model: "agent-model" } } },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://a.example/v1",
            models: [],
          },
          Embedding: {
            api: "openai-completions",
            baseUrl: "https://b.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved).toMatchObject({ provider: "embedding", model: "agent-model" });
    expect(resolved?.remote?.baseUrl).toBeUndefined();
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it.each([
    {
      requestedProvider: "auto",
      memoryProvider: "openai",
      providerConfig: undefined,
    },
    {
      requestedProvider: "embedding",
      memoryProvider: "gemini",
      providerConfig: {
        api: "openai-completions" as const,
        baseUrl: "https://embedding.example/v1",
        models: [],
      },
    },
  ])(
    "does not borrow memory settings for standalone or unrelated provider: $requestedProvider",
    ({ requestedProvider, memoryProvider, providerConfig }) => {
      const cfg = asConfig({
        memory: {
          search: {
            provider: memoryProvider,
            model: "memory-model",
            remote: { baseUrl: "https://memory.example/v1", apiKey: "memory-key" },
          },
        },
        models: providerConfig ? { providers: { [requestedProvider]: providerConfig } } : undefined,
      });

      expect(resolveMemorySearchConfigForProvider(cfg, "main", requestedProvider)).toBeNull();
    },
  );

  it.each([
    { sharedProvider: "openai", provider: "gemini", baseUrl: undefined },
    { sharedProvider: "openai", provider: "gemini", baseUrl: "https://other.example/v1" },
    { sharedProvider: "tenant-a", provider: "tenant-b", baseUrl: undefined },
  ])(
    "does not inherit another destination's credentials: $sharedProvider -> $provider",
    ({ sharedProvider, provider, baseUrl }) => {
      const resolved = resolve(
        {
          provider: sharedProvider,
          remote: {
            apiKey: "shared-owner-key",
            headers: { Authorization: "Bearer shared-owner" },
            batch: { enabled: true },
          },
        },
        { provider, remote: { baseUrl } },
      );
      expect(resolved?.remote).toMatchObject({ batch: { enabled: true } });
      expect(resolved?.remote?.apiKey).toBeUndefined();
      expect(resolved?.remote?.headers).toBeUndefined();
      expect(resolved?.remote?.baseUrl).toBe(baseUrl);
    },
  );

  it.each([
    { sharedProvider: "gemini", provider: "google" },
    { sharedProvider: "google", provider: "gemini" },
    { sharedProvider: "auto", provider: "openai" },
    { sharedProvider: undefined, provider: "openai" },
    { sharedProvider: "OpenAI", provider: "openai" },
  ])(
    "retains credentials for the same canonical provider: $sharedProvider -> $provider",
    ({ sharedProvider, provider }) => {
      expect(
        resolve({ provider: sharedProvider, remote: { apiKey: "same-owner-key" } }, { provider })
          ?.remote?.apiKey,
      ).toBe("same-owner-key");
    },
  );

  it("inherits a shared router and its credentials together across adapters", () => {
    const remote = {
      baseUrl: "https://router.example/v1",
      apiKey: "router-owned-key",
      headers: { "X-Router": "owner" },
    };
    expect(resolve({ provider: "openai", remote }, { provider: "gemini" })?.remote).toMatchObject(
      remote,
    );
    expect(
      resolve({ provider: "openai", remote }, { provider: "gemini", remote: { baseUrl: "" } })
        ?.remote?.apiKey,
    ).toBeUndefined();
  });

  it("retains the agent's inherited shared router for provider-only embeddings", () => {
    const remote = {
      baseUrl: "https://router.example/v1",
      apiKey: "router-owned-key",
      headers: { "X-Router": "owner" },
    };
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote,
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const normal = resolveMemorySearchConfig(cfg, "main");
    const providerOnly = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(normal?.remote).toMatchObject(remote);
    expect(providerOnly?.remote).toEqual(normal?.remote);
    expect(providerOnly).toMatchObject({
      provider: "box",
      model: "box-owned-model",
    });
  });

  it("retains the inherited shared router when a native adapter owns the shared route", () => {
    const remote = {
      baseUrl: "https://router.example/v1",
      apiKey: "router-owned-key",
      headers: { "X-Router": "owner" },
    };
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote,
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          openai: {
            api: "openai-completions",
            baseUrl: "https://openai-inference.example/v1",
            models: [],
          },
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const normal = resolveMemorySearchConfig(cfg, "main");
    const providerOnly = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(normal?.remote).toMatchObject(remote);
    expect(providerOnly?.remote).toEqual(normal?.remote);
    expect(providerOnly).toMatchObject({
      provider: "box",
      model: "box-owned-model",
    });
  });

  it("withholds inherited shared-router credentials when native and generic destinations differ", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote: {
            baseUrl: "https://router.example/v1?tenant=a/",
            apiKey: "router-owned-key",
            headers: { "X-Router": "owner" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://router.example/v1?tenant=a/",
    });
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("withholds inherited shared-router credentials when the shared provider is omitted", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          model: "shared-model",
          remote: {
            baseUrl: "https://router.example/v1?tenant=a/",
            apiKey: "router-owned-key",
            headers: { "X-Router": "owner" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://router.example/v1?tenant=a/",
    });
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("withholds shared-router credentials when the source adapter uses another request path", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "ollama",
          model: "nomic-embed-text",
          remote: {
            baseUrl: "https://ollama.example/v1",
            apiKey: "router-owned-key",
            headers: { "X-Router": "owner" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "box", model: "box-owned-model" },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote).toMatchObject({ baseUrl: "https://ollama.example/v1" });
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("rejects a malformed saved Memory endpoint before provider fallback", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "bge-m3",
          remote: { baseUrl: "not a valid url", apiKey: "memory-key" },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    expect(() => resolveMemorySearchConfigForProvider(cfg, "main", "embedding")).toThrow(
      "Invalid memory.search.remote.baseUrl",
    );
  });

  it("does not inherit a shared router when the agent selects another destination", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "shared-model",
          remote: {
            baseUrl: "https://router.example/v1",
            apiKey: "router-owned-key",
            headers: { "X-Router": "owner" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "box",
                model: "box-owned-model",
                remote: { baseUrl: "https://box.example/v1" },
              },
            },
          },
        },
      },
      models: {
        providers: {
          box: {
            api: "openai-completions",
            baseUrl: "https://box.example/v1",
            apiKey: "box-owned-key",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "box");
    expect(resolved?.remote).toMatchObject({ baseUrl: "https://box.example/v1" });
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
  });

  it("does not share saved Ollama model, width or credentials with canonical OpenAI-compatible selection", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "OpenAI-Compatible",
          model: "OpenAI-Compatible/nomic-embed-text",
          outputDimensionality: 4,
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: { "X-Memory": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "openai-compatible" },
            },
          },
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "ollama",
            baseUrl: "https://shared.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "openai-compatible");
    expect(resolved?.provider).toBe("openai-compatible");
    expect(resolved?.remote?.apiKey).toBeUndefined();
    expect(resolved?.remote?.headers).toBeUndefined();
    expect(resolved?.model).toBe("");
    expect(resolved?.outputDimensionality).toBeUndefined();
  });

  it("does not read inactive shared header SecretRefs when the agent overrides both embedding credentials", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: {
              "X-Shared": {
                source: "env",
                provider: "default",
                id: "SHARED_EMBEDDING_HEADER",
              },
            },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: {
                  apiKey: "agent-key",
                  headers: { "X-Agent": "on" },
                },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      apiKey: "agent-key",
      headers: { "X-Agent": "on" },
    });
  });

  it("keeps regular Memory selection inheriting shared defaults across provider spellings", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "OpenAI-Compatible",
          model: "OpenAI-Compatible/nomic-embed-text",
          outputDimensionality: 4,
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: { "X-Memory": "on" },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: { provider: "openai-compatible" },
            },
          },
        },
      },
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "ollama",
            baseUrl: "https://shared.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfig(cfg, "main");
    expect(resolved?.provider).toBe("openai-compatible");
    expect(resolved?.model).toBe("OpenAI-Compatible/nomic-embed-text");
    expect(resolved?.outputDimensionality).toBe(4);
  });

  it("ignores inactive shared header SecretRefs when inheriting only the shared API key", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: {
              "X-Shared": {
                source: "env",
                provider: "default",
                id: "MISSING_SHARED_HEADER",
              },
            },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { headers: { "X-Agent": "on" } },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      apiKey: "shared-memory-key",
      headers: { "X-Agent": "on" },
    });
  });

  it("ignores an inactive shared api-version SecretRef on a non-Azure destination", () => {
    const cfg = asConfig({
      memory: {
        search: {
          enabled: true,
          provider: "embedding",
          model: "bge-m3",
          remote: {
            baseUrl: "https://shared.example/v1",
            apiKey: "shared-memory-key",
            headers: {
              "api-version": {
                source: "env",
                provider: "default",
                id: "MISSING_SHARED_API_VERSION",
              },
            },
          },
        },
      },
      agents: {
        defaults: {},
        entries: {
          main: {
            memory: {
              search: {
                provider: "embedding",
                remote: { headers: { "X-Agent": "on" } },
              },
            },
          },
        },
      },
      models: {
        providers: {
          embedding: {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    });

    const resolved = resolveMemorySearchConfigForProvider(cfg, "main", "embedding");
    expect(resolved?.remote).toMatchObject({
      baseUrl: "https://shared.example/v1",
      apiKey: "shared-memory-key",
      headers: { "X-Agent": "on" },
    });
  });

  it.each([
    { search: { experimental: { sessionMemory: true } }, enabledBy: "sessionMemory" },
    { search: { rememberAcrossConversations: true }, enabledBy: "conversation recall" },
  ])("keeps a requested session source when $enabledBy is enabled", ({ search }) => {
    const resolved = resolve({ sources: ["memory", "sessions"], ...search });

    expect(resolved?.searchSources).toContain("sessions");
    expect(resolved?.sessionSourceExcluded).toBe(false);
  });
});
