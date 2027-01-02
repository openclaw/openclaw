import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  clearEmbeddingProviders,
  registerEmbeddingProvider,
  type EmbeddingProviderAdapter,
} from "./embedding-providers.js";

const mocks = vi.hoisted(() => ({
  resolvePluginCapabilityProviders: vi.fn<
    typeof import("./capability-provider-runtime.js").resolvePluginCapabilityProviders
  >(() => []),
  resolvePluginCapabilityProvider: vi.fn<
    typeof import("./capability-provider-runtime.js").resolvePluginCapabilityProvider
  >(() => undefined),
}));

// mock-isolation: fixture capability providers avoid loading or invoking installed plugins.
vi.mock("./capability-provider-runtime.js", () => mocks);

let runtimeModule: typeof import("./embedding-provider-runtime.js");

function createCapabilityAdapter(id: string): EmbeddingProviderAdapter {
  return { id, create: async () => ({ provider: null }) };
}

function expectCapabilityLookup(providerId: string, cfg?: OpenClawConfig) {
  expect(mocks.resolvePluginCapabilityProvider).toHaveBeenCalledWith({
    key: "embeddingProviders",
    providerId,
    cfg,
  });
}

function providerIds() {
  return runtimeModule.listEmbeddingProviders().map((adapter) => adapter.id);
}

const cfg: OpenClawConfig = {
  models: {
    providers: {
      "tenant-embeddings": {
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:11434/v1",
        models: [],
      },
    },
  },
};

beforeEach(async () => {
  clearEmbeddingProviders();
  mocks.resolvePluginCapabilityProviders.mockReset().mockReturnValue([]);
  mocks.resolvePluginCapabilityProvider.mockReset().mockReturnValue(undefined);
  runtimeModule = await import("./embedding-provider-runtime.js");
});

afterEach(clearEmbeddingProviders);

describe("embedding provider runtime resolution", () => {
  it("falls back to declared capability adapters when the registry is cold", () => {
    mocks.resolvePluginCapabilityProviders.mockReturnValue([createCapabilityAdapter("ollama")]);
    mocks.resolvePluginCapabilityProvider.mockReturnValue(createCapabilityAdapter("ollama"));

    expect(providerIds()).toEqual(["openai-compatible", "ollama"]);
    expect(runtimeModule.getEmbeddingProvider("ollama")?.id).toBe("ollama");
    expect(mocks.resolvePluginCapabilityProviders).toHaveBeenCalledTimes(1);
    expectCapabilityLookup("ollama");
  });

  it("maps configured OpenAI-compatible provider ids to the core adapter when no exact provider exists", () => {
    expect(runtimeModule.getEmbeddingProvider("tenant-embeddings", cfg)?.id).toBe(
      "openai-compatible",
    );
    expectCapabilityLookup("tenant-embeddings", cfg);
  });

  it("keeps the public lookup exact and configured while scoping canonical fallback to CLI resolution", () => {
    const canonicalCfg: OpenClawConfig = {
      models: {
        providers: {
          "openai-compatible": {
            api: "openai-completions",
            baseUrl: "https://provider.example/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.getEmbeddingProvider("OpenAI-Compatible", canonicalCfg)).toBeUndefined();
    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI-Compatible", canonicalCfg)).toBe(
      "openai-compatible",
    );
    expect(runtimeModule.getEmbeddingProviderForCli("OpenAI-Compatible", canonicalCfg)?.id).toBe(
      "openai-compatible",
    );
  });

  it("preserves an exact configured OpenAI-compatible provider id beside a case-variant entry", () => {
    const caseVariantCfg: OpenClawConfig = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
          "openai-compatible": {
            api: "openai-completions",
            baseUrl: "https://lower.example/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.getEmbeddingProvider("OpenAI-Compatible", caseVariantCfg)).toBeUndefined();
    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI-Compatible", caseVariantCfg)).toBe(
      "OpenAI-Compatible",
    );
    expect(runtimeModule.getEmbeddingProviderForCli("OpenAI-Compatible", caseVariantCfg)?.id).toBe(
      "openai-compatible",
    );
  });

  it("preserves a configured api mapping ahead of the canonical provider fallback", () => {
    const ollama = createCapabilityAdapter("ollama");
    mocks.resolvePluginCapabilityProvider.mockImplementation(({ providerId }) =>
      providerId === "ollama" ? ollama : undefined,
    );
    const mappingCfg: OpenClawConfig = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.getEmbeddingProvider("OpenAI-Compatible", mappingCfg)).toBe(ollama);
    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI-Compatible", mappingCfg)).toBe(
      "OpenAI-Compatible",
    );
    expect(runtimeModule.getEmbeddingProviderForCli("OpenAI-Compatible", mappingCfg)).toBe(ollama);
    expectCapabilityLookup("ollama", mappingCfg);
  });

  it("prefers an exact plugin adapter over a configured OpenAI-compatible alias", () => {
    const adapter = createCapabilityAdapter("tenant-embeddings");
    mocks.resolvePluginCapabilityProvider.mockImplementation(({ providerId }) =>
      providerId === "tenant-embeddings" ? adapter : undefined,
    );

    expect(runtimeModule.getEmbeddingProvider("tenant-embeddings", cfg)).toBe(adapter);
    expect(mocks.resolvePluginCapabilityProvider).toHaveBeenCalledOnce();
  });

  it("prefers registered adapters over declared capability fallback adapters with the same id", () => {
    const registered = createCapabilityAdapter("openai");
    registerEmbeddingProvider({ ...registered });
    mocks.resolvePluginCapabilityProviders.mockReturnValue([createCapabilityAdapter("openai")]);

    expect(runtimeModule.getEmbeddingProvider("openai")).toStrictEqual(registered);
    expect(providerIds()).toEqual(["openai-compatible", "openai"]);
    expect(mocks.resolvePluginCapabilityProviders).toHaveBeenCalledTimes(1);
  });

  it("keeps an exact configured route when its embedding adapter is unavailable", () => {
    const unavailableCfg: OpenClawConfig = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "anthropic-messages",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
          "openai-compatible": {
            api: "openai-completions",
            baseUrl: "https://lower.example/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI-Compatible", unavailableCfg)).toBe(
      "OpenAI-Compatible",
    );
    expect(
      runtimeModule.getEmbeddingProviderForCli("OpenAI-Compatible", unavailableCfg),
    ).toBeUndefined();
    expect(runtimeModule.getEmbeddingProvider("openai-compatible", unavailableCfg)?.id).toBe(
      "openai-compatible",
    );
  });

  it("treats spelling variants as the same route only when they resolve to the same configured entry", () => {
    const singleEntryCfg: OpenClawConfig = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
        },
      },
    };
    const splitEntryCfg: OpenClawConfig = {
      models: {
        providers: {
          "OpenAI-Compatible": {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
          "openai-compatible": {
            api: "openai-completions",
            baseUrl: "https://lower.example/v1",
            models: [],
          },
        },
      },
    };

    expect(
      runtimeModule.resolveCliEmbeddingProviderRouteId("OpenAI-Compatible", singleEntryCfg),
    ).toBe(runtimeModule.resolveCliEmbeddingProviderRouteId("openai-compatible", singleEntryCfg));
    expect(
      runtimeModule.resolveCliEmbeddingProviderRouteId("OpenAI-Compatible", splitEntryCfg),
    ).not.toBe(
      runtimeModule.resolveCliEmbeddingProviderRouteId("openai-compatible", splitEntryCfg),
    );
    expect(runtimeModule.resolveCliEmbeddingProviderRouteId("Tenant", splitEntryCfg)).toBe(
      runtimeModule.resolveCliEmbeddingProviderRouteId("tenant", splitEntryCfg),
    );
    expect(
      runtimeModule.resolveCliEmbeddingProviderRouteId("OpenAI-compatible", splitEntryCfg),
    ).toBe("config:OpenAI-Compatible");
    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI-compatible", splitEntryCfg)).toBe(
      "OpenAI-Compatible",
    );
  });

  it("passes the configured key to native adapters for non-exact selector spellings", () => {
    const nativeAdapter = createCapabilityAdapter("openai");
    mocks.resolvePluginCapabilityProvider.mockImplementation(({ providerId }) =>
      providerId.toLowerCase() === "openai" ? nativeAdapter : undefined,
    );
    const nativeCfg: OpenClawConfig = {
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://gateway.example/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.resolveCliEmbeddingProviderId("OpenAI", nativeCfg)).toBe("openai");
    expect(runtimeModule.getEmbeddingProviderForCli("OpenAI", nativeCfg)).toBe(nativeAdapter);
  });

  it("recognizes automatic selectors before probing configured adapters", () => {
    const ollama = createCapabilityAdapter("ollama");
    mocks.resolvePluginCapabilityProvider.mockImplementation(({ providerId }) =>
      providerId === "ollama" ? ollama : undefined,
    );
    const automaticLookupCfg: OpenClawConfig = {
      models: {
        providers: {
          auto: {
            api: "ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.resolveCliEmbeddingProviderId("auto", automaticLookupCfg)).toBe("auto");
    expect(runtimeModule.resolveCliEmbeddingProviderId("Auto", automaticLookupCfg)).toBe("Auto");
    expect(mocks.resolvePluginCapabilityProvider).not.toHaveBeenCalled();
  });

  it("gives automatic selectors one route identity without resolving adapters", () => {
    const automaticCfg: OpenClawConfig = {
      models: {
        providers: {
          auto: {
            api: "openai-completions",
            baseUrl: "https://lower.example/v1",
            models: [],
          },
          Auto: {
            api: "openai-completions",
            baseUrl: "https://upper.example/v1",
            models: [],
          },
        },
      },
    };

    expect(runtimeModule.resolveCliEmbeddingProviderRouteId("auto", automaticCfg)).toBe(
      runtimeModule.resolveCliEmbeddingProviderRouteId("Auto", automaticCfg),
    );
    expect(mocks.resolvePluginCapabilityProvider).not.toHaveBeenCalled();
  });
});
