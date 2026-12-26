import path from "node:path";
import { setCurrentManifestModelIdNormalizationPolicies } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { describe, expect, it, vi } from "vitest";
import { CONTEXT_WINDOW_HARD_MIN_TOKENS } from "../agents/context-window-guard.js";
import { configForProviders } from "../agents/model-auth.fixtures.test-support.js";
import * as providerModelNormalizationRuntime from "../agents/provider-model-normalization.runtime.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import type { OpenClawConfig } from "../config/config.js";
import { applyModelDefaults } from "../config/defaults.js";
import { createConfigIO } from "../config/io.factory.js";
import { hasDefaultedMaxTokens } from "../config/model-provider-rows.js";
import { captureRuntimeConfigWithSource } from "../config/runtime-config-capture-state.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import * as currentPluginMetadataSnapshot from "../plugins/current-plugin-metadata-snapshot.js";
import * as manifestContractEligibility from "../plugins/manifest-contract-eligibility.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import {
  applyCustomApiConfig,
  buildAnthropicVerificationProbeRequest,
  buildOpenAiVerificationProbeRequest,
  parseNonInteractiveCustomApiFlags,
  resolveCustomModelAliasError,
  resolveCustomProviderId,
} from "./onboard-custom-config.js";
import { createTestModelDefinition } from "./test-runtime-config-helpers.js";

const EXPECTED_CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const tempDirs = useStateDatabaseTempDirs();

function localProviderConfig(saved: ModelProviderConfig) {
  return configForProviders({
    local: { baseUrl: "https://other.example/v1", models: [] },
    "local-2": saved,
  });
}

describe("resolveCustomProviderId", () => {
  it("keeps the saved adapter on an implicit Foundry rerun", () => {
    const baseUrl = "https://fixture.services.ai.azure.com/openai/v1";
    const config: OpenClawConfig = localProviderConfig({
      baseUrl,
      api: "openai-responses",
      models: [],
    });
    const flags = parseNonInteractiveCustomApiFlags(
      { baseUrl, providerId: "local", modelId: "chat" },
      config,
    );
    const result = applyCustomApiConfig({ config, ...flags });
    expect(result.config.models?.providers?.["local-2"]?.api).toBe("openai-responses");
  });
  it("removes managed headers when selecting no-auth on a Foundry rerun", () => {
    const baseUrl = "https://fixture.services.ai.azure.com/openai/v1";
    const config: OpenClawConfig = localProviderConfig({
      baseUrl,
      api: "openai-completions",
      apiKey: "test-marker",
      headers: {
        "Api-Key": "test-marker",
        "x-routing-group": "blue",
      },
      models: [],
    });
    const result = applyCustomApiConfig({
      config,
      baseUrl,
      providerId: "local",
      modelId: "chat",
      compatibility: "openai",
      noAuth: true,
    });
    const provider = result.config.models?.providers?.["local-2"];
    expect(provider?.auth).toBe("none");
    expect(provider?.apiKey).toBeUndefined();
    expect(provider?.headers).toEqual({ "x-routing-group": "blue" });
  });
  it.each([false, true])(
    "respects an explicit free ID after the base was removed (%s)",
    (explicit) => {
      const root = "custom-localhost-1234";
      const url = "http://localhost:1234/v2";
      const savedId = `${root}-3`;
      const saved = { baseUrl: url, headers: { "x-note": "authored" }, models: [] };
      const result = applyCustomApiConfig({
        config: configForProviders({ [savedId]: saved }),
        baseUrl: url,
        modelId: "new-model",
        compatibility: "openai",
        providerId: explicit ? root : undefined,
      });
      expect(result.providerId).toBe(explicit ? root : savedId);
      expect(result.providerIdRenamedFrom).toBeUndefined();
      const providers = result.config.models?.providers;
      expect(Object.keys(providers ?? {})).toEqual(explicit ? [savedId, root] : [savedId]);
      expect(providers?.[savedId]?.headers).toEqual(saved.headers);
      expect(providers?.[savedId]?.models.map((model) => model.id)).toEqual(
        explicit ? [] : ["new-model"],
      );
    },
  );

  it.each([
    ["/v2", "/v2", undefined, "custom-localhost-1234-2", "custom-localhost-1234"],
    ["/v2", "/v2/", undefined, "custom-localhost-1234-2", "custom-localhost-1234"],
    ["/v2/", "/v2", undefined, "custom-localhost-1234-2", "custom-localhost-1234"],
    ["/v2", "/v3", undefined, "custom-localhost-1234-3", "custom-localhost-1234"],
    ["/v2", "/v2", "custom-localhost-1234-2", "custom-localhost-1234-2", undefined],
    ["/v2", "/v2", "chosen-provider", "chosen-provider", undefined],
  ])(
    "resolves stored %s and requested %s with explicit id %s to %s",
    (storedPath, requestedPath, providerId, expectedId, providerIdRenamedFrom) => {
      expect(
        resolveCustomProviderId({
          config: configForProviders({
            "custom-localhost-1234": { baseUrl: "http://localhost:1234/v1", models: [] },
            "custom-localhost-1234-2": {
              baseUrl: `http://localhost:1234${storedPath}`,
              models: [],
            },
          }),
          baseUrl: `http://localhost:1234${requestedPath}`,
          providerId,
        }),
      ).toEqual({
        providerId: expectedId,
        ...(providerIdRenamedFrom ? { providerIdRenamedFrom } : {}),
      });
    },
  );
});

const manifestPlugins = [
  {
    modelIdNormalization: {
      providers: {
        custom: {
          aliases: {
            latest: "modern-model",
          },
        },
      },
    },
  },
] satisfies Array<Pick<PluginManifestRecord, "modelIdNormalization">>;

function buildCustomProviderConfig(contextWindow: number): OpenClawConfig {
  return configForProviders({
    custom: {
      api: "openai-completions",
      baseUrl: "https://llm.example.com/v1",
      models: [
        createTestModelDefinition("foo-large", {
          contextWindow,
          maxTokens: contextWindow > CONTEXT_WINDOW_HARD_MIN_TOKENS ? 4096 : 1024,
        }),
      ],
    },
  });
}

const customModel = {
  baseUrl: "https://llm.example.com/v1",
  modelId: "foo-large",
  compatibility: "openai",
  providerId: "custom",
} as const;

function applyCustomModelForOps(agents: NonNullable<OpenClawConfig["agents"]>, alias: string) {
  return applyCustomApiConfig({
    config: { agents },
    ...customModel,
    alias,
    target: { agentId: "ops", agentDir: "/tmp/ops-agent", workspaceDir: "/tmp/ops-workspace" },
  });
}

it("keeps explicit custom-provider model state on its authored owner", () => {
  const result = applyCustomModelForOps(
    {
      ownership: "explicit",
      defaults: {
        systemAgent: { agentId: "ops" },
        model: { primary: "anthropic/global" },
        models: { "anthropic/global": { alias: "Global" } },
      },
      entries: {
        main: { model: { primary: "anthropic/main" } },
        OPS: {
          model: { primary: "openai/ops" },
          models: { "openai/ops": { alias: "Operations" } },
          modelPolicy: { allow: ["openai/ops"] },
        },
      },
    },
    "Custom",
  );

  expect(result.config.agents?.entries?.OPS?.model).toEqual({ primary: "custom/foo-large" });
  expect(result.config.agents?.entries?.OPS?.models).toEqual({
    "openai/ops": { alias: "Operations" },
    "custom/foo-large": { alias: "Custom" },
  });
  expect(result.config.agents?.entries?.OPS?.modelPolicy).toEqual({ allow: ["openai/ops"] });
  expect(result.config.agents?.entries?.main?.model).toEqual({ primary: "anthropic/main" });
  expect(result.config.agents?.defaults?.model).toEqual({ primary: "anthropic/global" });
  expect(result.config.agents?.defaults?.models).toEqual({
    "anthropic/global": { alias: "Global" },
  });
  expect(result.config.models?.providers?.custom?.models?.map((model) => model.id)).toEqual([
    "foo-large",
  ]);
});

it("rejects custom aliases already used by the selected agent", () => {
  expect(() =>
    applyCustomModelForOps(
      {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "ops" } },
        entries: { ops: { models: { "openai/ops": { alias: "Operations" } } } },
      },
      "Operations",
    ),
  ).toThrow("Alias Operations already points to openai/ops.");
});

it("validates authored and inherited aliases without discovering plugin metadata", () => {
  setCurrentManifestModelIdNormalizationPolicies(undefined);
  const currentSnapshot = vi
    .spyOn(currentPluginMetadataSnapshot, "getCurrentPluginMetadataSnapshot")
    .mockImplementation(() => {
      throw new Error("authored alias validation must not inspect plugin metadata");
    });
  const loadedSnapshot = vi
    .spyOn(manifestContractEligibility, "loadManifestMetadataSnapshot")
    .mockImplementation(() => {
      throw new Error("authored alias validation must not load plugin metadata");
    });
  const runtimeNormalization = vi
    .spyOn(providerModelNormalizationRuntime, "normalizeProviderModelIdWithRuntime")
    .mockImplementation(() => {
      throw new Error("authored alias validation must not load provider runtime");
    });
  const cfg = {
    agents: {
      defaults: {
        models: {
          "anthropic/global": { alias: "Global" },
          "custom/latest": { alias: "Legacy" },
          "custom/modern-model": { alias: "Canonical" },
        },
      },
      entries: { ops: { models: { "openai/ops": { alias: "Operations" } } } },
    },
  } as OpenClawConfig;

  try {
    for (const [raw, provider, model, expected] of [
      ["Operations", "custom", "new-model", "Alias Operations already points to openai/ops."],
      ["Global", "custom", "new-model", "Alias Global already points to anthropic/global."],
      ["Operations", "openai", "ops", undefined],
      ["Legacy", "custom", "modern-model", undefined],
      ["Canonical", "custom", "latest", undefined],
    ] as const) {
      expect(
        resolveCustomModelAliasError({
          raw,
          cfg,
          agentId: "ops",
          modelRef: { provider, model },
          manifestPlugins,
        }),
      ).toBe(expected);
    }
  } finally {
    setCurrentManifestModelIdNormalizationPolicies(undefined);
    currentSnapshot.mockRestore();
    loadedSnapshot.mockRestore();
    runtimeNormalization.mockRestore();
  }
});

it("preserves the roster when applying custom-provider model state", () => {
  const result = applyCustomModelForOps(
    {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "ops" } },
      entries: {
        main: { name: "Main" },
        ops: { name: "Operations" },
      },
    },
    "Custom",
  );

  expect(result.config.agents).not.toHaveProperty("list");
  expect(result.config.agents?.entries).toEqual({
    main: { name: "Main" },
    ops: {
      name: "Operations",
      model: { primary: "custom/foo-large" },
      models: { "custom/foo-large": { alias: "Custom" } },
    },
  });
  expect(result.config.models?.providers?.custom?.models?.map((model) => model.id)).toEqual([
    "foo-large",
  ]);
});

it("uses azure responses-specific headers and body for openai verification probes", () => {
  const request = buildOpenAiVerificationProbeRequest({
    baseUrl: "https://my-resource.openai.azure.com",
    apiKey: "azure-test-key",
    modelId: "gpt-4.1",
  });

  expect(request.endpoint).toBe("https://my-resource.openai.azure.com/openai/v1/responses");
  expect(request.headers["api-key"]).toBe("azure-test-key");
  expect(request.headers.Authorization).toBeUndefined();
  expect(request.body).toEqual({
    model: "gpt-4.1",
    input: "Hi",
    max_output_tokens: 16,
    stream: false,
  });
});
it("uses Azure Foundry chat-completions probes for services.ai URLs", () => {
  const request = buildOpenAiVerificationProbeRequest({
    baseUrl: "https://my-resource.services.ai.azure.com",
    apiKey: "azure-test-key",
    modelId: "deepseek-v3-0324",
  });

  expect(request.endpoint).toBe(
    "https://my-resource.services.ai.azure.com/openai/deployments/deepseek-v3-0324/chat/completions?api-version=2024-10-21",
  );
  expect(request.headers["api-key"]).toBe("azure-test-key");
  expect(request.headers.Authorization).toBeUndefined();
  expect(request.body).toEqual({
    model: "deepseek-v3-0324",
    messages: [{ role: "user", content: "Hi" }],
    max_tokens: 16,
    stream: false,
  });
});
it("uses expanded max_tokens for anthropic verification probes", () => {
  const request = buildAnthropicVerificationProbeRequest({
    baseUrl: "https://example.com",
    apiKey: "test-key",
    modelId: "detected-model",
  });

  expect(request.endpoint).toBe("https://example.com/v1/messages");
  expect(request.body.max_tokens).toBe(1);
});

describe("applyCustomApiConfig", () => {
  it.each([
    [
      "preserves explicit small context window when already valid",
      8192,
      undefined,
      8192,
      undefined,
    ],
    [
      "updates existing non-azure custom model input when image support is explicitly requested",
      CONTEXT_WINDOW_HARD_MIN_TOKENS,
      true,
      EXPECTED_CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW_TOKENS,
      ["text", "image"],
    ],
  ] as const)("%s", (_name, contextWindow, supportsImageInput, expectedWindow, expectedInput) => {
    const result = applyCustomApiConfig({
      config: buildCustomProviderConfig(contextWindow),
      ...customModel,
      ...(supportsImageInput ? { supportsImageInput } : {}),
    });
    const model = result.config.models?.providers?.custom?.models?.find(
      (entry) => entry.id === "foo-large",
    );
    expect(model?.contextWindow).toBe(expectedWindow);
    if (expectedInput) {
      expect(model?.input).toEqual(expectedInput);
    }
  });

  it.each([
    ...["ftp://localhost/v1", "not-a-url"].map((baseUrl) => ({
      name: `unsupported base URL ${baseUrl}`,
      params: {
        config: {},
        baseUrl,
        modelId: "foo-large",
        compatibility: "openai" as const,
      },
      expectedMessage: "Custom provider base URL must be a valid HTTP or HTTPS URL.",
    })),
    {
      name: "explicit provider ids that normalize to empty",
      params: {
        config: {},
        baseUrl: "https://llm.example.com/v1",
        modelId: "foo-large",
        compatibility: "openai" as const,
        providerId: "!!!",
      },
      expectedMessage: "Custom provider ID must include letters, numbers, or hyphens.",
    },
  ])("rejects $name", ({ params, expectedMessage }) => {
    expect(() => applyCustomApiConfig(params)).toThrow(expectedMessage);
  });

  it.each([
    [undefined, undefined, 32_768, true, true],
    [undefined, undefined, 32_768, true, false],
    [32_768, undefined, 32_768, false, true],
    [undefined, 8192, 8192, false, true],
  ] as const)(
    "preserves authored output limits across setup and reload (model=%s, provider=%s, runtime=%s, defaulted=%s, captured=%s)",
    async (modelLimit, providerLimit, runtimeLimit, defaulted, captured) => {
      const home = tempDirs.make("openclaw-custom-output-");
      const io = createConfigIO({
        env: { HOME: home, OPENCLAW_STATE_DIR: home },
        configPath: path.join(home, "openclaw.json"),
        homedir: () => home,
        pluginValidation: "core-only",
      });
      let config: OpenClawConfig = {};
      if (modelLimit !== undefined || providerLimit !== undefined) {
        const model = createTestModelDefinition(customModel.modelId, { contextWindow: 128_000 });
        Reflect.deleteProperty(model, "maxTokens");
        if (modelLimit !== undefined) {
          model.maxTokens = modelLimit;
        }
        config = configForProviders({
          custom: { baseUrl: customModel.baseUrl, maxTokens: providerLimit, models: [model] },
        });
      }
      for (let pass = 0; pass < 2; pass++) {
        const result = applyCustomApiConfig({ config, ...customModel, compatibility: "anthropic" });
        await io.writeConfigFile(result.config);
        const snapshot = await io.readConfigFileSnapshot();
        expect(snapshot.valid).toBe(true);
        const saved = snapshot.sourceConfig.models?.providers?.custom;
        expect(saved?.maxTokens).toBe(providerLimit);
        expect(saved?.models[0]?.maxTokens).toBe(modelLimit);
        const runtime = applyModelDefaults(snapshot.sourceConfig, {
          manifestRegistry: { plugins: [] },
        });
        const model = runtime.models?.providers?.custom?.models[0];
        expect(model?.maxTokens).toBe(runtimeLimit);
        expect(hasDefaultedMaxTokens(model)).toBe(defaulted);
        config = captured
          ? captureRuntimeConfigWithSource(runtime, snapshot.sourceConfig)
          : runtime;
        expect(model?.contextWindow).toBe(128_000);
      }
    },
  );

  it("produces azure-specific config for Azure OpenAI URLs with reasoning model", () => {
    const result = applyCustomApiConfig({
      config: {},
      baseUrl: "https://user123-resource.openai.azure.com",
      modelId: "o4-mini",
      compatibility: "openai",
      apiKey: "abcd1234",
    });
    const providerId = result.providerId!;
    const provider = result.config.models?.providers?.[providerId];

    expect(provider?.baseUrl).toBe("https://user123-resource.openai.azure.com/openai/v1");
    expect(provider?.api).toBe("azure-openai-responses");
    expect(provider?.authHeader).toBe(false);
    expect(provider?.headers).toEqual({ "api-key": "abcd1234" });

    const model = provider?.models?.find((m) => m.id === "o4-mini");
    expect(Object.entries(model ?? {})).toEqual([
      ["id", "o4-mini"],
      ["name", "o4-mini (Custom Provider)"],
      ["contextWindow", 400_000],
      ["maxTokens", 16_384],
      ["input", ["text", "image"]],
      ["cost", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
      ["reasoning", true],
      ["compat", { supportsStore: false }],
    ]);

    const modelRef = `${providerId}/${result.modelId}`;
    expect(result.config.agents?.defaults?.models?.[modelRef]?.params?.thinking).toBe("medium");
  });

  it("strips pre-existing deployment path from Azure URL in stored config", () => {
    const result = applyCustomApiConfig({
      config: {},
      baseUrl: "https://my-resource.openai.azure.com/openai/deployments/gpt-4",
      modelId: "gpt-4",
      compatibility: "openai",
      apiKey: "key456",
    });
    const providerId = result.providerId!;
    const provider = result.config.models?.providers?.[providerId];

    expect(provider?.baseUrl).toBe("https://my-resource.openai.azure.com/openai/v1");
  });

  it.each([
    [
      "persists auth none for no-auth custom endpoints",
      undefined,
      true,
      undefined,
      "none",
      undefined,
    ],
    [
      "clears stale keys and auth modes when switching a provider to no-auth",
      { auth: "api-key", apiKey: "stale-key" },
      true,
      undefined,
      "none",
      undefined,
    ],
    [
      "clears a previous auth none when a real key is supplied later",
      { auth: "none" },
      undefined,
      "fresh-key",
      undefined,
      "fresh-key",
    ],
  ] as const)("%s", (_name, previous, noAuth, apiKey, expectedAuth, expectedKey) => {
    const providerId = "custom-studio-example-ts-net";
    const baseUrl = "https://studio.example.ts.net/v1";
    const result = applyCustomApiConfig({
      config: previous
        ? configForProviders({
            [providerId]: { baseUrl, api: "openai-completions", models: [], ...previous },
          })
        : {},
      baseUrl,
      modelId: "qwen3.8",
      compatibility: "openai",
      ...(noAuth ? { noAuth } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(previous ? { providerId } : {}),
    });
    const provider = result.config.models?.providers?.[previous ? providerId : result.providerId!];
    expect(provider?.auth).toBe(expectedAuth);
    expect(provider?.apiKey).toBe(expectedKey);
  });

  it.each([
    { baseUrl: "https://claude-compatible.example.ts.net", compatibility: "anthropic" },
    { baseUrl: "https://resource.openai.azure.com", compatibility: "openai" },
    { baseUrl: "https://llm.example.com/v1", compatibility: "openai-responses" },
  ] as const)("rejects no-auth on $baseUrl before saving", ({ baseUrl, compatibility }) => {
    expect(() =>
      applyCustomApiConfig({
        ...parseNonInteractiveCustomApiFlags({
          baseUrl,
          modelId: "some-model",
          compatibility,
          noAuth: true,
        }),
        config: {},
      }),
    ).toThrow(/auth: "none"/);
  });

  it("accepts no-auth flags when the selected model overrides Responses with Completions", () => {
    const model = makeProviderModelFixture<"openai-completions">({
      provider: "custom",
      id: "foo-large",
      baseUrl: "https://llm.example.com/v1",
      api: "openai-completions",
    });
    const result = applyCustomApiConfig({
      ...parseNonInteractiveCustomApiFlags({
        baseUrl: model.baseUrl,
        modelId: model.id,
        providerId: "custom",
        compatibility: "openai-responses",
        noAuth: true,
      }),
      config: configForProviders({
        custom: { baseUrl: model.baseUrl, api: "openai-responses", models: [model] },
      }),
    });
    expect(result.config.models?.providers?.custom).toMatchObject({
      api: "openai-responses",
      auth: "none",
      models: [{ id: model.id, api: "openai-completions" }],
    });
  });

  it.each([true, false])(
    "rejects a Responses model override with explicit no-auth: %s",
    (noAuth) => {
      const provider = {
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        auth: "none",
        models: [
          createTestModelDefinition("foo-large", {
            api: "openai-responses",
            contextWindow: 128_000,
          }),
        ],
      } satisfies ModelProviderConfig;
      expect(() =>
        applyCustomApiConfig({
          config: configForProviders({ custom: provider }),
          baseUrl: provider.baseUrl,
          modelId: "foo-large",
          compatibility: "openai",
          providerId: "custom",
          noAuth,
        }),
      ).toThrow(/auth: "none"/);
    },
  );

  const azureResource = "https://fixture.openai.azure.com";
  it("reuses a legacy Azure deployment suffix without changing its query or fragment", () => {
    const suffix = "?route=blue/#chat/";
    const result = applyCustomApiConfig({
      config: localProviderConfig({
        baseUrl: `${azureResource}/openai/deployments/chat${suffix}`,
        models: [],
      }),
      baseUrl: `${azureResource}${suffix}`,
      modelId: "chat",
      compatibility: "openai",
      providerId: "local",
    });
    expect(result.providerId).toBe("local-2");
    expect(result.config.models?.providers?.["local-2"]?.baseUrl).toBe(
      `${azureResource}/openai/v1${suffix}`,
    );
  });

  it.each([
    "http://fixture.openai.azure.com",
    `${azureResource}:8443`,
    `${azureResource}/openai/deployments/chat?route=blue`,
    `${azureResource}/openai/deployments/chat#chat`,
    `${azureResource}/openai/deployments/chat/extra`,
  ])("does not reuse a distinct Azure endpoint for %s", (baseUrl) => {
    const saved = { baseUrl: `${azureResource}/openai/v1`, models: [] };
    const result = applyCustomApiConfig({
      config: localProviderConfig(saved),
      baseUrl,
      providerId: "local",
      modelId: "chat",
      compatibility: "openai",
    });
    expect(result.providerId).toBe("local-3");
  });

  it("retains unrelated headers when refreshing a suffixed Azure provider's managed key header", () => {
    const baseUrl = `${azureResource}/openai/v1`;
    const apiKey = { source: "env", provider: "default", id: "UNUSED_FIXTURE_KEY" } as const;
    const config: OpenClawConfig = localProviderConfig({
      baseUrl,
      apiKey,
      headers: {
        "X-Routing-Group": "blue",
        "Api-Key": "old fixture",
        AuThOrIzAtIoN: "old fixture",
      },
      models: [],
    });
    const result = applyCustomApiConfig({
      config,
      baseUrl,
      modelId: "chat",
      compatibility: "openai",
      providerId: "local",
    });
    expect(result.providerId).toBe("local-2");
    expect(result.config.models?.providers?.["local-2"]?.headers).toEqual({
      "X-Routing-Group": "blue",
      "api-key": apiKey,
    });
  });

  it("re-onboard updates existing Azure provider instead of creating a duplicate", () => {
    const oldProviderId = "custom-my-resource-openai-azure-com";
    const result = applyCustomApiConfig({
      config: configForProviders({
        [oldProviderId]: {
          baseUrl: "https://my-resource.openai.azure.com/openai/deployments/gpt-4",
          api: "openai-completions",
          models: [createTestModelDefinition("gpt-4", { contextWindow: 1, maxTokens: 1 })],
        },
      }),
      baseUrl: "https://my-resource.openai.azure.com",
      modelId: "gpt-4",
      compatibility: "openai",
      apiKey: "key789",
    });

    expect(result.providerId).toBe(oldProviderId);
    expect(result.providerIdRenamedFrom).toBeUndefined();
    const provider = result.config.models?.providers?.[oldProviderId];
    expect(provider?.baseUrl).toBe("https://my-resource.openai.azure.com/openai/v1");
    expect(provider?.api).toBe("azure-openai-responses");
    expect(provider?.authHeader).toBe(false);
    expect(provider?.headers).toEqual({ "api-key": "key789" });
    expect(provider?.models[0]?.maxTokens).toBe(1);
  });

  it.each([
    ["http://127.0.0.1:18751/v1", "http://127.0.0.1:18751/v1/"],
    ["http://127.0.0.1:18751/v1/", "http://127.0.0.1:18751/v1"],
    ["http://127.0.0.1:18751/v1///", " http://127.0.0.1:18751/v1// "],
  ])("reuses a custom provider at %s when setup receives %s", (storedUrl, baseUrl) => {
    const providerId = "custom-127-0-0-1-18751";
    const retainedModel = createTestModelDefinition("retained-model");
    const config: OpenClawConfig = configForProviders({
      [providerId]: {
        baseUrl: storedUrl,
        api: "openai-completions",
        auth: "none",
        headers: { "x-custom-header": "retained" },
        models: [retainedModel],
      },
    });
    const result = applyCustomApiConfig({
      config,
      baseUrl,
      modelId: "proof-model",
      compatibility: "openai",
    });

    expect(result.providerId).toBe(providerId);
    expect(result.providerIdRenamedFrom).toBeUndefined();
    expect(Object.keys(result.config.models?.providers ?? {})).toEqual([providerId]);
    expect(result.config.models?.providers?.[providerId]).toMatchObject({
      baseUrl: "http://127.0.0.1:18751/v1",
      auth: "none",
      headers: { "x-custom-header": "retained" },
      models: [retainedModel, expect.objectContaining({ id: "proof-model" })],
    });
    expect(result.config.agents?.defaults?.model).toEqual({
      primary: "custom-127-0-0-1-18751/proof-model",
    });
    expect(config.models?.providers?.[providerId]?.baseUrl).toBe(storedUrl);
  });

  it.each(["http://old.example.com/v1", "http://localhost:11434/v2"])(
    "renames provider id when the non-Azure endpoint differs from %s",
    (storedUrl) => {
      const result = applyCustomApiConfig({
        config: configForProviders({
          custom: {
            baseUrl: storedUrl,
            api: "openai-completions",
            models: [
              createTestModelDefinition("old-model", {
                name: "Old",
                contextWindow: 1,
                maxTokens: 1,
              }),
            ],
          },
        }),
        baseUrl: "http://localhost:11434/v1",
        modelId: "llama3",
        compatibility: "openai",
        providerId: "custom",
      });

      expect(result.providerId).toBe("custom-2");
      expect(result.providerIdRenamedFrom).toBe("custom");
      expect(Object.keys(result.config.models?.providers ?? {}).toSorted()).toEqual([
        "custom",
        "custom-2",
      ]);
      const provider = result.config.models?.providers?.["custom-2"];
      expect(provider?.baseUrl).toBe("http://localhost:11434/v1");
      expect(provider?.models?.[0]?.id).toBe("llama3");
    },
  );

  it("preserves existing per-model thinking when already set for azure reasoning model", () => {
    const providerId = "custom-my-resource-openai-azure-com";
    const modelRef = `${providerId}/o3-mini`;
    const result = applyCustomApiConfig({
      config: {
        agents: {
          defaults: {
            models: {
              [modelRef]: { params: { thinking: "high" } },
            },
          },
        },
      } as OpenClawConfig,
      baseUrl: "https://my-resource.openai.azure.com",
      modelId: "o3-mini",
      compatibility: "openai",
      apiKey: "key",
    });
    expect(result.config.agents?.defaults?.models?.[modelRef]?.params?.thinking).toBe("high");
  });

  it.each([
    [undefined, "medium"],
    [false, false],
    ["off", "off"],
    ["disabled", "disabled"],
    ["high", "high"],
    [null, "medium"],
    ["", "medium"],
    [0, "medium"],
  ] as const)("preserves Azure thinking %j as %j when rerunning setup", (thinking, expected) => {
    const providerId = "azure-fixture";
    const modelRef = `${providerId}/o3-mini`;
    const params = { temperature: 0.2, ...(thinking === undefined ? {} : { thinking }) };
    const config: OpenClawConfig = {
      ...configForProviders({
        [providerId]: {
          baseUrl: "https://fixture.openai.azure.com/openai/v1",
          api: "azure-openai-responses",
          models: [createTestModelDefinition("o3-mini")],
        },
      }),
      agents: { defaults: { models: { [modelRef]: { params } } } },
    };
    const original = structuredClone(config);
    const result = applyCustomApiConfig({
      config,
      baseUrl: "https://fixture.openai.azure.com",
      modelId: "o3-mini",
      providerId,
      compatibility: "openai",
      setAsPrimary: false,
    });
    expect(result.config.agents?.defaults?.models?.[modelRef]?.params).toEqual({
      temperature: 0.2,
      thinking: expected,
    });
    expect(config).toEqual(original);
  });

  it.each([false, true])(
    "preserves each imported Azure deployment's thinking for explicit ownership %s",
    (explicit) => {
      const providerId = "azure-fixture";
      const modelIds = ["o3-mini", "gpt-5", "o4-mini", "gpt-4.1"];
      const models = {
        "azure-fixture/o3-mini": { params: { thinking: false, temperature: 0.2 } },
        "azure-fixture/gpt-5": { params: { thinking: "high" } },
        "azure-fixture/o4-mini": { params: { topP: 0.8 } },
        "azure-fixture/gpt-4.1": { params: { temperature: 0.1 } },
        "azure-fixture/untouched": { params: { thinking: false, topP: 0.2 } },
      };
      const sharedModels = { "other/shared": { params: { thinking: "low" } } };
      const otherAgent = { models: { "other/model": { params: { thinking: false } } } };
      const config: OpenClawConfig = {
        ...configForProviders({
          [providerId]: {
            baseUrl: "https://fixture.openai.azure.com/openai/v1",
            api: "azure-openai-responses",
            models: modelIds.map((id) => createTestModelDefinition(id)),
          },
        }),
        agents: explicit
          ? {
              ownership: "explicit",
              defaults: { models: sharedModels },
              entries: { main: { models }, other: otherAgent },
            }
          : { defaults: { models } },
      };
      const original = structuredClone(config);
      const result = applyCustomApiConfig({
        config,
        baseUrl: "https://fixture.openai.azure.com",
        modelId: "o3-mini",
        modelIds,
        providerId,
        compatibility: "openai",
        preserveExistingModelMetadata: true,
        setAsPrimary: false,
        ...(explicit
          ? {
              target: {
                agentId: "main",
                agentDir: "/agents/main",
                workspaceDir: "/workspace/main",
              },
            }
          : {}),
      });
      const selectedModels = explicit
        ? result.config.agents?.entries?.main?.models
        : result.config.agents?.defaults?.models;
      expect(selectedModels).toEqual({
        ...models,
        "azure-fixture/o4-mini": { params: { topP: 0.8, thinking: "medium" } },
      });
      if (explicit) {
        expect(result.config.agents?.defaults?.models).toEqual(sharedModels);
        expect(result.config.agents?.entries?.other).toEqual(otherAgent);
      }
      expect(config).toEqual(original);
    },
  );
});

describe("parseNonInteractiveCustomApiFlags", () => {
  it("parses required flags and defaults compatibility to openai", () => {
    const result = parseNonInteractiveCustomApiFlags({
      baseUrl: " https://llm.example.com/v1 ",
      modelId: " foo-large ",
      apiKey: " custom-test-key ",
      providerId: " my-custom ",
    });

    expect(result).toEqual({
      baseUrl: "https://llm.example.com/v1",
      modelId: "foo-large",
      compatibility: "openai",
      apiKey: "custom-test-key", // pragma: allowlist secret
      providerId: "my-custom",
    });
  });

  it.each(["openai", "openai-responses"])(
    "allows omitted model ids for %s discovery",
    (compatibility) => {
      expect(
        parseNonInteractiveCustomApiFlags({
          baseUrl: "https://llm.example.com/v1",
          compatibility,
        }),
      ).toEqual({ baseUrl: "https://llm.example.com/v1", modelId: "", compatibility });
    },
  );

  it("requires an explicit model id for Anthropic compatibility", () => {
    expect(() =>
      parseNonInteractiveCustomApiFlags({
        baseUrl: "https://llm.example.com",
        compatibility: "anthropic",
      }),
    ).toThrow("--custom-model-id");
  });

  it("parses explicit compatibility, image input, and no-auth flags", () => {
    const result = parseNonInteractiveCustomApiFlags({
      baseUrl: "https://llm.example.com/v1",
      modelId: "foo-large",
      compatibility: "openai-responses",
      supportsImageInput: true,
      noAuth: true,
    });

    expect(result).toEqual({
      baseUrl: "https://llm.example.com/v1",
      modelId: "foo-large",
      compatibility: "openai-responses",
      supportsImageInput: true,
      noAuth: true,
    });
  });

  it("rejects no-auth combined with an API key", () => {
    expect(() =>
      parseNonInteractiveCustomApiFlags({
        baseUrl: "https://llm.example.com/v1",
        modelId: "foo-large",
        apiKey: "custom-test-key", // pragma: allowlist secret
        noAuth: true,
      }),
    ).toThrow("--custom-no-auth cannot be combined with --custom-api-key");
  });

  it("rejects invalid compatibility values", () => {
    expect(() =>
      parseNonInteractiveCustomApiFlags({
        baseUrl: "https://llm.example.com/v1",
        modelId: "foo-large",
        compatibility: "xmlrpc",
      }),
    ).toThrow('Invalid --custom-compatibility (use "openai", "openai-responses", or "anthropic").');
  });
});
