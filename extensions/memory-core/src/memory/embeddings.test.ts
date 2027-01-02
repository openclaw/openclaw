import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmbeddingProvider,
  resolveEmbeddingProviderFallbackModel,
  resolveEmbeddingProviderFallbackRemote,
  resolveEmbeddingProviderIndexIdentity,
} from "./embeddings.js";

const mockEmbeddingRegistry = vi.hoisted(() => ({
  adapters: new Map<string, MemoryEmbeddingProviderAdapter>(),
  lookupConfigs: [] as Array<OpenClawConfig | undefined>,
  acquireLocalService: vi.fn(async () => undefined),
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-embeddings", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("openclaw/plugin-sdk/memory-core-host-engine-embeddings")
  >()),
  getMemoryEmbeddingProvider: (id: string, config?: OpenClawConfig) => {
    mockEmbeddingRegistry.lookupConfigs.push(config);
    return mockEmbeddingRegistry.adapters.get(id);
  },
}));

const missingBedrockCredentialsError = new Error(
  'No API key found for provider "bedrock". AWS credentials are not available.',
);

function createOptions(
  provider: string,
  acquireLocalService = mockEmbeddingRegistry.acquireLocalService,
) {
  return {
    config: { plugins: { enabled: false } } as OpenClawConfig,
    agentDir: "/tmp/openclaw-agent",
    provider,
    fallback: "none",
    model: "",
    acquireLocalService,
  };
}

function createMissingCredentialsAdapter(
  overrides: Partial<MemoryEmbeddingProviderAdapter> = {},
): MemoryEmbeddingProviderAdapter {
  return {
    id: "bedrock",
    transport: "remote",
    autoSelectPriority: 60,
    formatSetupError: coerceErrorMessage,
    create: async () => {
      throw missingBedrockCredentialsError;
    },
    ...overrides,
  };
}

function createConstantEmbeddingProvider(
  id: string,
  model: string,
  coordinate: number,
): MemoryEmbeddingProvider {
  return {
    id,
    model,
    embed: async () => [coordinate],
    embedBatch: async (texts) => texts.map(() => [coordinate]),
  };
}

function registerTestMemoryAdapter(adapter: MemoryEmbeddingProviderAdapter): void {
  mockEmbeddingRegistry.adapters.set(adapter.id, adapter);
}

describe("createEmbeddingProvider", () => {
  beforeEach(() => {
    mockEmbeddingRegistry.adapters.clear();
    mockEmbeddingRegistry.lookupConfigs = [];
    mockEmbeddingRegistry.acquireLocalService.mockReset();
  });

  it("uses the provider's canonical model for cold identity and creation without inventing a cache key", async () => {
    registerTestMemoryAdapter({
      id: "Tenant",
      normalizeModel: ({ model }) => model.replace(/^Tenant\//, ""),
      create: async ({ model }) => ({
        provider: createConstantEmbeddingProvider("Tenant", model, 1),
      }),
    });
    const options = { ...createOptions("Tenant"), model: " Tenant/embed-v1 " };
    expect(resolveEmbeddingProviderIndexIdentity(options)).toEqual({
      provider: { id: "Tenant", model: "embed-v1" },
      cacheKeyData: undefined,
      aliases: undefined,
    });
    expect((await createEmbeddingProvider(options)).provider?.model).toBe("embed-v1");
    expect(resolveEmbeddingProviderIndexIdentity({ ...options, model: "" })?.provider).toEqual({
      id: "Tenant",
      model: "",
    });
  });

  it("does not apply a CLI-resolved adapter to ordinary memory creation", async () => {
    registerTestMemoryAdapter({
      id: "openai-compatible",
      transport: "remote",
      create: async ({ model }) => ({
        provider: createConstantEmbeddingProvider("openai-compatible", model, 1),
      }),
    });
    const config = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
        },
      },
    } as OpenClawConfig;

    await expect(
      createEmbeddingProvider({
        ...createOptions("OpenAI-Compatible"),
        config,
        model: "bge-m3",
      }),
    ).rejects.toThrow("Unknown memory embedding provider: OpenAI-Compatible");
  });

  it("uses the CLI-resolved adapter without re-resolving the provider in memory creation", async () => {
    const cliAdapter: MemoryEmbeddingProviderAdapter = {
      id: "openai-compatible",
      transport: "remote",
      create: async ({ model, provider }) => ({
        provider: createConstantEmbeddingProvider(`${provider ?? "cli"}:${model}`, model, 1),
      }),
    };
    const config = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
        },
      },
    } as OpenClawConfig;

    const result = await createEmbeddingProvider({
      ...createOptions("OpenAI-Compatible"),
      config,
      model: "bge-m3",
      providerAdapter: cliAdapter,
    });

    expect(result.provider?.id).toBe("OpenAI-Compatible:bge-m3");
    expect(result.provider?.model).toBe("bge-m3");
  });

  it("does not fall back to the canonical adapter for a different configured api", async () => {
    registerTestMemoryAdapter({
      id: "openai-compatible",
      transport: "remote",
      create: async ({ model }) => ({
        provider: createConstantEmbeddingProvider("openai-compatible", model, 1),
      }),
    });
    const config = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "anthropic-messages",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
        },
      },
    } as OpenClawConfig;

    await expect(
      createEmbeddingProvider({
        ...createOptions("OpenAI-Compatible"),
        config,
        model: "bge-m3",
      }),
    ).rejects.toThrow("Unknown memory embedding provider: OpenAI-Compatible");
  });

  it.each(["none", "NoNe"])("preserves the primary error with fallback %s", async (fallback) => {
    registerTestMemoryAdapter(createMissingCredentialsAdapter());

    await expect(
      createEmbeddingProvider({ ...createOptions("bedrock"), fallback }),
    ).rejects.toThrow(missingBedrockCredentialsError.message);
  });

  it.each(["primary", "fallback"] as const)(
    "does not run setup-error hooks after a cancelled %s factory settles",
    async (phase) => {
      const controller = new AbortController();
      const cancelled = new Error("Embedding setup cancelled");
      const formatSetupError = vi.fn(coerceErrorMessage);
      const cancelledCreate: MemoryEmbeddingProviderAdapter["create"] = async () => {
        await Promise.resolve();
        controller.abort(cancelled);
        throw missingBedrockCredentialsError;
      };
      registerTestMemoryAdapter(
        createMissingCredentialsAdapter(
          phase === "primary" ? { create: cancelledCreate, formatSetupError } : {},
        ),
      );
      const fallbackCreate = vi.fn(cancelledCreate);
      registerTestMemoryAdapter({
        id: "ollama",
        create: fallbackCreate,
        formatSetupError,
      });

      await expect(
        createEmbeddingProvider({
          ...createOptions("bedrock"),
          fallback: "ollama",
          signal: controller.signal,
        }),
      ).rejects.toBe(cancelled);
      expect(formatSetupError).not.toHaveBeenCalled();
      if (phase === "primary") {
        expect(fallbackCreate).not.toHaveBeenCalled();
      }
    },
  );

  it("drops the fallback remote config when it contains only primary-provider fields", () => {
    expect(resolveEmbeddingProviderFallbackRemote(undefined)).toBeUndefined();
    expect(
      resolveEmbeddingProviderFallbackRemote({
        baseUrl: "https://primary-openai.invalid/v1",
        apiKey: "synthetic-primary-openai-api-key",
        headers: { Authorization: "Bearer synthetic-primary-openai-auth" },
      }),
    ).toBeUndefined();
  });

  it("does not retry the primary provider as its own fallback", async () => {
    const create = vi.fn<MemoryEmbeddingProviderAdapter["create"]>(async () => {
      throw new Error("synthetic primary provider unavailable");
    });
    registerTestMemoryAdapter({ id: "openai", create });

    await expect(
      createEmbeddingProvider({ ...createOptions("openai"), fallback: "openai" }),
    ).rejects.toThrow("synthetic primary provider unavailable");

    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps the primary endpoint and credentials out of the creation fallback", async () => {
    const fallback = "ollama";
    const primaryCreate = vi.fn<MemoryEmbeddingProviderAdapter["create"]>(async () => {
      throw new Error("synthetic primary provider unavailable");
    });
    const fallbackCreate = vi.fn<MemoryEmbeddingProviderAdapter["create"]>(async () => ({
      provider: createConstantEmbeddingProvider(fallback, `${fallback}-embedding`, 1),
    }));
    registerTestMemoryAdapter({ id: "openai", create: primaryCreate });
    registerTestMemoryAdapter({ id: fallback, create: fallbackCreate });

    const sharedRemote = {
      batch: {
        enabled: true,
        wait: false,
        concurrency: 2,
        pollIntervalMs: 250,
        timeoutMinutes: 5,
      },
    };
    const remote = {
      baseUrl: "https://primary-openai.invalid/v1",
      apiKey: "synthetic-primary-openai-api-key",
      headers: {
        Authorization: "Bearer synthetic-primary-openai-auth",
        "X-OpenAI-Secret": "synthetic-primary-openai-header",
      },
      ...sharedRemote,
    };
    const fallbackProviderConfig = {
      baseUrl: `https://${fallback}-provider.invalid/v1`,
      apiKey: "synthetic-fallback-owned-api-key",
      headers: { "X-Fallback-Auth": "synthetic-fallback-owned-header" },
      models: [],
    };
    const primaryOptions = createOptions("openai");
    const config = {
      ...primaryOptions.config,
      models: { providers: { [fallback]: fallbackProviderConfig } },
    } satisfies OpenClawConfig;
    const local = { modelPath: "/tmp/synthetic-memory-model.gguf", contextSize: 2048 };

    const result = await createEmbeddingProvider({
      ...primaryOptions,
      config,
      fallback,
      model: "text-embedding-3-small",
      remote,
      inputType: "passage",
      queryInputType: "query",
      documentInputType: "document",
      outputDimensionality: 768,
      local,
    });

    expect(primaryCreate.mock.calls[0]?.[0]).toMatchObject({ remote, config });
    expect(fallbackCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: fallback,
        remote: sharedRemote,
        config,
        agentDir: primaryOptions.agentDir,
        acquireLocalService: primaryOptions.acquireLocalService,
        model: "text-embedding-3-small",
        inputType: "passage",
        queryInputType: "query",
        documentInputType: "document",
        dimensions: 768,
        fallback: "none",
        local,
      }),
    );
    expect(fallbackCreate.mock.calls[0]?.[0].remote).toEqual(sharedRemote);
    expect(result).toMatchObject({
      requestedProvider: "openai",
      fallbackFrom: "openai",
      provider: { id: fallback },
    });
  });

  it.each([
    { name: "fallback that serves its own model", fallbackDefaultModel: "nomic-embed-text" },
    { name: "fallback without a default model", fallbackDefaultModel: undefined },
  ])("hands the creation fallback the model it serves: $name", async ({ fallbackDefaultModel }) => {
    const primaryModel = "text-embedding-3-small";
    const fallbackCreate = vi.fn<MemoryEmbeddingProviderAdapter["create"]>(async ({ model }) => ({
      provider: createConstantEmbeddingProvider("ollama", model, 1),
    }));
    registerTestMemoryAdapter({
      id: "openai",
      defaultModel: primaryModel,
      create: async () => {
        throw new Error("synthetic primary provider unavailable");
      },
    });
    registerTestMemoryAdapter({
      id: "ollama",
      ...(fallbackDefaultModel ? { defaultModel: fallbackDefaultModel } : {}),
      create: fallbackCreate,
    });

    const options = { ...createOptions("openai"), model: primaryModel, fallback: "ollama" };
    const result = await createEmbeddingProvider(options);

    const runtimeActivationModel = resolveEmbeddingProviderFallbackModel(
      "ollama",
      primaryModel,
      options.config,
    );
    const expectedModel = fallbackDefaultModel ?? primaryModel;
    expect(runtimeActivationModel).toBe(expectedModel);
    expect(fallbackCreate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama", model: expectedModel }),
    );
    expect(fallbackCreate.mock.calls[0]![0]).not.toHaveProperty("dimensions");

    expect(result.provider?.model).toBe(expectedModel);
  });

  it.each(["auto", "Auto"])(
    "resolves %s to the default provider without auto-selection",
    async (provider) => {
      registerTestMemoryAdapter(createMissingCredentialsAdapter({ autoSelectPriority: 10 }));
      registerTestMemoryAdapter({
        id: "openai",
        transport: "remote",
        autoSelectPriority: 20,
        create: async () => ({
          provider: createConstantEmbeddingProvider("openai", "text-embedding-3-small", 1),
        }),
      });

      const options = createOptions(provider);
      expect(resolveEmbeddingProviderIndexIdentity(options)?.provider.id).toBe("openai");
      const result = await createEmbeddingProvider(options);

      expect(result).toMatchObject({ provider: { id: "openai" }, requestedProvider: "openai" });
    },
  );

  it("uses config-scoped generic defaults for creation, cold identity, and fallback", async () => {
    registerTestMemoryAdapter({
      id: "openai-compatible",
      defaultModel: "generic-default",
      create: async ({ model }) => ({
        provider: createConstantEmbeddingProvider("generic", model, 1),
      }),
    });
    const options = createOptions("openai-compatible");

    expect((await createEmbeddingProvider(options)).provider).toMatchObject({
      id: "generic",
      model: "generic-default",
    });
    expect(resolveEmbeddingProviderIndexIdentity(options)?.provider).toEqual({
      id: "openai-compatible",
      model: "generic-default",
    });
    expect(
      resolveEmbeddingProviderFallbackModel("openai-compatible", "source-model", options.config),
    ).toBe("generic-default");
    expect(mockEmbeddingRegistry.lookupConfigs).toEqual([
      options.config,
      options.config,
      options.config,
    ]);
  });

  it("keeps concurrent provider creation bound to each caller's local-service hook", async () => {
    const observedHooks: unknown[] = [];
    registerTestMemoryAdapter({
      id: "openai-compatible",
      create: async (options) => {
        observedHooks.push(options.acquireLocalService);
        await Promise.resolve();
        return {
          provider: createConstantEmbeddingProvider("generic", "generic-model", 1),
        };
      },
    });
    const firstAcquire = vi.fn(async () => undefined);
    const secondAcquire = vi.fn(async () => undefined);

    await Promise.all([
      createEmbeddingProvider(createOptions("openai-compatible", firstAcquire)),
      createEmbeddingProvider(createOptions("openai-compatible", secondAcquire)),
    ]);

    expect(observedHooks).toEqual([firstAcquire, secondAcquire]);
  });

  it("reports the llama.cpp plugin install command when local is unregistered", async () => {
    await expect(createEmbeddingProvider(createOptions("local"))).rejects.toThrow(
      "openclaw plugins install @openclaw/llama-cpp-provider",
    );
  });
});
