import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createAnthropicMessagesTransportStreamFn } from "@openclaw/ai/transports";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
  runProviderCatalog,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { MINIMAX_OAUTH_MARKER } from "openclaw/plugin-sdk/provider-auth";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelDefinitionConfig,
  ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import minimax from "../../extensions/minimax/index.js";
import { createOpenAICompletionsTransportStreamFn } from "../../packages/ai/src/transports/openai-completions-transport.js";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
} from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { createProviderRuntimeTestMock } from "../../src/agents/embedded-agent-runner/model.provider-runtime.test-support.js";
import { resolveModelWithPreparedRegistry } from "../../src/agents/embedded-agent-runner/model.registry-resolution.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "../../src/agents/plugin-model-catalog.js";
import { applyPreparedRuntimeAuthToModel } from "../../src/agents/provider-request-config.js";
import { AuthStorage } from "../../src/agents/sessions/auth-storage.js";
import { ModelRegistry } from "../../src/agents/sessions/model-registry.js";
import {
  resolveThinkingProfile,
  resolveThinkingSelectionForModel,
} from "../../src/auto-reply/thinking.js";
import { copyModelOutputLimit } from "../../src/config/model-provider-rows.js";
import { validateConfigObjectRaw } from "../../src/config/validation-core.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../../src/plugins/provider-runtime-model.types.js";

let apiProvider: ProviderPlugin;
let portalProvider: ProviderPlugin;
let apiStaticModels: ModelDefinitionConfig[];
beforeAll(async () => {
  const { providers } = await registerProviderPlugin({
    plugin: minimax,
    id: "minimax",
    name: "MiniMax",
  });
  apiProvider = requireRegisteredProvider(providers, "minimax");
  portalProvider = requireRegisteredProvider(providers, "minimax-portal");
  const catalog = await apiProvider.staticCatalog?.run({
    config: {},
    env: {},
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  assert(catalog && "providers" in catalog && catalog.providers.minimax);
  apiStaticModels = catalog.providers.minimax.models;
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearLiveCatalogCacheForTests();
});

const modelId = "MiniMax-M4";
const key = "sk-api-fixture";
async function discoverM4(
  provider: ProviderPlugin,
  rows: object[],
  endpoint?: { api: "openai-completions"; baseUrl: string },
) {
  const portal = provider.id === "minimax-portal";
  const apiKey = portal ? "fixture-oauth" : key;
  const catalogFetch = vi.fn<typeof fetch>(async () => Response.json({ data: rows }));
  vi.stubGlobal("fetch", catalogFetch);
  const catalog = await runProviderCatalog({
    provider,
    config: endpoint
      ? { models: { providers: { [provider.id]: { ...endpoint, models: [] } } } }
      : {},
    env: {},
    resolveProviderApiKey: () => ({ apiKey: portal ? undefined : key }),
    resolveProviderAuth: () => ({
      apiKey: MINIMAX_OAUTH_MARKER,
      discoveryApiKey: apiKey,
      mode: "oauth",
      source: "profile",
    }),
  });
  const route = catalog && "provider" in catalog ? catalog.provider : undefined;
  if (!route) {
    throw new Error("Missing authenticated model listing");
  }
  const call = catalogFetch.mock.calls[0];
  expect(call).toBeDefined();
  const headers = new Headers(call?.[1]?.headers);
  expect([headers.get("x-api-key"), headers.get("authorization")]).toEqual(
    portal || endpoint ? [null, `Bearer ${apiKey}`] : [key, null],
  );
  const rowsForModel = buildInlineProviderModels({ [provider.id]: route }).filter(
    (row) => row.id === modelId,
  );
  expect(rowsForModel).toHaveLength(1);
  const selected = completeInlineProviderModel(rowsForModel[0]!, route);
  const auth = await provider.prepareRuntimeAuthV2?.({
    capability: "chat",
    provider: provider.id,
    modelId,
    model: selected,
    apiKey,
    authMode: portal ? "oauth" : "api-key",
    env: {},
  });
  const model = applyPreparedRuntimeAuthToModel(selected, auth);
  expect(model.cost).toEqual(
    portal
      ? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          unpriced: ["input", "output", "cacheRead", "cacheWrite"],
        }
      : { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0, unpriced: ["cacheWrite"] },
  );
  const query = {
    provider: provider.id,
    model: modelId,
    catalog: [model],
    providerPolicySource: { providers: [{ provider }] },
  };
  return {
    listed: route.models?.find(({ id }) => id === modelId),
    model,
    profile: resolveThinkingProfile(query),
    select: (level?: "off" | "low" | "medium" | "high" | "xhigh" | "max") =>
      resolveThinkingSelectionForModel({ ...query, level }),
  };
}

async function captureM4Request(
  provider: ProviderPlugin,
  model: ProviderRuntimeModel,
  level?: "low" | "medium" | "high" | "xhigh" | "max" | "off",
  maxTokens?: number,
  hook: "wrapStreamFn" | "wrapSimpleCompletionStreamFn" = "wrapStreamFn",
) {
  const wrapped = provider[hook]?.({
    provider: provider.id,
    modelId: model.id,
    thinkingLevel: level,
    streamFn:
      model.api === "openai-completions"
        ? createOpenAICompletionsTransportStreamFn()
        : createAnthropicMessagesTransportStreamFn(),
  });
  if (!wrapped) {
    throw new Error("Missing registered stream wrapper");
  }
  let body: unknown;
  const http: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    expect(new URL(request.url).origin).toBe(new URL(model.baseUrl).origin);
    expect(new URL(request.url).pathname).toBe(
      model.api === "openai-completions" ? "/v1/chat/completions" : "/anthropic/v1/messages",
    );
    body = await request.json();
    return Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "captured" } },
      { status: 400 },
    );
  };
  await runWithAiTransportHost(createAiTransportHost({ buildModelFetch: () => http }), async () => {
    const stream = await wrapped(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
      {
        apiKey: provider.id === "minimax" ? key : "fixture-oauth",
        // The Anthropic wrapper must keep the selected level when a caller passes high.
        reasoning:
          model.api === "anthropic-messages" && (level === "max" || level === "xhigh")
            ? "high"
            : level,
        maxTokens,
      },
    );
    expect((await stream.result()).stopReason).toBe("error");
  });
  expect(body).toBeDefined();
  return body;
}

it.each(["minimax", "minimax-portal"])(
  "sends the discovered M4 profile on %s",
  async (providerId) => {
    const provider = providerId === "minimax" ? apiProvider : portalProvider;
    const { model, profile, select } = await discoverM4(provider, [{ id: "MiniMax-M4" }]);
    const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
    expect(model).toMatchObject({
      reasoning: true,
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ["text", "image"],
      compat: { defaultThinkingLevel: "max", thinkingLevels: efforts },
    });
    expect(profile.levels.map(({ id: levelId }) => levelId)).toEqual(efforts);
    expect(profile.defaultLevel).toBe("max");
    expect(select("off").supported).toBe(false);
    expect(select().level).toBe("max");
    expect(await captureM4Request(provider, model)).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      max_tokens: 131_072,
    });
    for (const level of efforts) {
      expect(select(level)).toMatchObject({ level, supported: true });
      expect(await captureM4Request(provider, model, level, 300_000)).toMatchObject({
        thinking: { type: "adaptive" },
        output_config: { effort: level },
        max_tokens: 131_072,
      });
    }
  },
);

const openAIEndpoint = {
  api: "openai-completions",
  baseUrl: "https://api.minimax.io/v1",
} as const;

it("sends every advertised M4 effort on the OpenAI-compatible route", async () => {
  const { model, profile, select } = await discoverM4(
    apiProvider,
    [{ id: "MiniMax-M4" }],
    openAIEndpoint,
  );
  expect(model.api).toBe("openai-completions");
  const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
  expect(profile.levels.map(({ id: levelId }) => levelId)).toEqual(efforts);
  expect(select().level).toBe("max");
  expect(await captureM4Request(apiProvider, model)).toMatchObject({ reasoning_effort: "max" });
  for (const level of efforts) {
    expect(await captureM4Request(apiProvider, model, level)).toMatchObject({
      reasoning_effort: level,
    });
  }
});

it.each([
  ["minimax", undefined],
  ["minimax-portal", undefined],
  ["minimax", openAIEndpoint],
] as const)("honors a configured M4 default on %s (endpoint: %o)", async (providerId, endpoint) => {
  const provider = providerId === "minimax" ? apiProvider : portalProvider;
  const { model } = await discoverM4(provider, [{ id: "MiniMax-M4" }], endpoint);
  const configured: ProviderRuntimeModel = {
    ...model,
    compat: { ...model.compat, defaultThinkingLevel: "medium" },
  };
  const sent = (effort: string) =>
    endpoint ? { reasoning_effort: effort } : { output_config: { effort } };
  for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
    const capture = (level?: "low" | "max") =>
      captureM4Request(provider, configured, level, undefined, hook);
    expect(await capture()).toMatchObject(sent("medium"));
    expect(await capture("low")).toMatchObject(sent("low"));
    expect(await capture("max")).toMatchObject(sent("max"));
  }
});

it("sends no M4 effort on the OpenAI-compatible route when the account lacks reasoning", async () => {
  const { model, profile } = await discoverM4(
    apiProvider,
    [{ id: "MiniMax-M4", reasoning: false }],
    openAIEndpoint,
  );
  expect(profile.levels.map(({ id: levelId }) => levelId)).toEqual(["off"]);
  for (const level of [undefined, "max"] as const) {
    expect(await captureM4Request(apiProvider, model, level)).not.toHaveProperty(
      "reasoning_effort",
    );
  }
});

it.each([
  ["minimax", false],
  ["minimax", true],
  ["minimax-portal", false],
  ["minimax-portal", true],
] as const)("keeps M4 account restrictions on %s (reversed: %s)", async (providerId, reverse) => {
  const provider = providerId === "minimax" ? apiProvider : portalProvider;
  const rows = [
    { id: "MiniMax-M4", context_length: 65_536, max_input_tokens: 32_768 },
    {
      id: "MiniMax-M4",
      max_tokens: 2_048,
      capabilities: { thinking: { supported: false }, image_input: { supported: false } },
    },
    { id: "MiniMax-M4", reasoning: true, input_modalities: ["text", "image"] },
    { id: "MiniMax-M4", archived: true, max_input_tokens: 1, max_tokens: 1 },
  ];
  const { model, profile } = await discoverM4(provider, reverse ? rows.toReversed() : rows);
  expect(model).toMatchObject({
    reasoning: false,
    input: ["text"],
    contextWindow: 65_536,
    contextTokens: 32_768,
    maxTokens: 2_048,
  });
  expect(profile.levels.map(({ id: levelId }) => levelId)).toEqual(["off"]);
  expect(profile.defaultLevel).toBe("off");
  const body = await captureM4Request(provider, model, "high", 300_000);
  expect(body).toMatchObject({ max_tokens: 2_048 });
  expect(body).not.toHaveProperty("thinking");
  expect(body).not.toHaveProperty("output_config.effort");
});

it.each([
  ["minimax", false],
  ["minimax", true],
  ["minimax-portal", false],
  ["minimax-portal", true],
] as const)("ignores a retired M4 duplicate on %s (reversed: %s)", async (providerId, reverse) => {
  const provider = providerId === "minimax" ? apiProvider : portalProvider;
  const rows = [
    {
      id: "MiniMax-M4",
      context_length: 65_536,
      max_tokens: 2_048,
      reasoning: true,
      input_modalities: ["text", "image"],
    },
    {
      id: "MiniMax-M4",
      archived: false,
      deprecated: true,
      max_input_tokens: 1,
      max_tokens: 1,
      capabilities: { thinking: { supported: false }, image_input: { supported: false } },
    },
  ];
  const { model, profile } = await discoverM4(provider, reverse ? rows.toReversed() : rows);
  expect(model).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 65_536,
    maxTokens: 2_048,
    compat: {
      defaultThinkingLevel: "max",
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    },
  });
  expect(profile.levels.map(({ id: levelId }) => levelId)).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  expect(profile.defaultLevel).toBe("max");
  expect(await captureM4Request(provider, model, "high", 300_000)).toMatchObject({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    max_tokens: 2_048,
  });
});

it.each([
  ["minimax", false],
  ["minimax", true],
  ["minimax-portal", false],
  ["minimax-portal", true],
] as const)(
  "ignores an M4 embedding that shares the chat model's id on %s (reversed: %s)",
  async (providerId, reverse) => {
    const provider = providerId === "minimax" ? apiProvider : portalProvider;
    const rows = [
      { id: "MiniMax-M4", mode: "chat", context_length: 65_536, max_tokens: 2_048 },
      {
        id: "MiniMax-M4",
        mode: "embedding",
        context_length: 8_192,
        max_input_tokens: 4_096,
        max_tokens: 1,
        input_modalities: ["text"],
        reasoning: false,
      },
    ];
    const { listed, model, profile } = await discoverM4(
      provider,
      reverse ? rows.toReversed() : rows,
    );
    expect(listed?.inference?.chat).not.toBe(false);
    expect(model).toMatchObject({
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 65_536,
      maxTokens: 2_048,
    });
    expect(model.contextTokens).toBeUndefined();
    expect(profile.defaultLevel).toBe("max");
  },
);

it.each<{
  label: string;
  id?: string;
  baseUrl?: string;
  providerLimit?: number;
  requestLimit?: number;
  expectedNumeric: number;
  expectedWire: number;
  expectedHookSource?: "discovered";
  expectedSource?: "configured" | "discovered";
}>([
  { label: "Flash connection-only proxy", expectedNumeric: 131_072, expectedWire: 48_384 },
  {
    label: "Flash connection-only native",
    baseUrl: "https://api.minimax.io/anthropic",
    expectedNumeric: 131_072,
    expectedWire: 48_384,
  },
  {
    label: "M4 explicit catalog policy",
    id: "MiniMax-M4",
    expectedNumeric: 131_072,
    expectedWire: 131_072,
    expectedHookSource: "discovered",
    expectedSource: "discovered",
  },
  {
    label: "Flash configured provider cap",
    providerLimit: 65_536,
    expectedNumeric: 65_536,
    expectedWire: 65_536,
    expectedSource: "configured",
  },
  {
    label: "Flash request override",
    requestLimit: 4096,
    expectedNumeric: 131_072,
    expectedWire: 4096,
  },
])(
  "keeps runtime budget declarations for $label",
  async ({
    label: _label,
    id = "MiniMax-M3.1-Flash",
    baseUrl = "https://proxy.example.test/anthropic",
    providerLimit,
    requestLimit,
    expectedNumeric,
    expectedWire,
    expectedHookSource,
    expectedSource,
  }) => {
    const parsed = validateConfigObjectRaw({
      models: {
        mode: "replace",
        providers: {
          minimax: {
            api: "anthropic-messages",
            baseUrl,
            models: [],
            ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
          },
        },
      },
    });
    assert(parsed.ok);
    const cfg = parsed.config;
    const registry = ModelRegistry.fromCapturedSources(
      AuthStorage.inMemory(),
      "/synthetic/runtime-models.json",
      {
        config: cfg,
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
      },
    );
    let returned: ProviderRuntimeModel | null | undefined;
    const resolved: ProviderRuntimeModel | undefined = await resolveModelWithPreparedRegistry({
      provider: "minimax",
      modelId: id,
      modelRegistry: registry,
      cfg,
      manifestAlias: { provider: "minimax" },
      preparedAuthProfile: {},
      runtimeHooks: {
        ...createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
        runProviderDynamicModel: ({ context }) => {
          returned = apiProvider.resolveDynamicModel?.(context);
          return returned;
        },
      },
    });
    assert(returned && resolved);
    expect(returned).toMatchObject({ id, api: "anthropic-messages", baseUrl, maxTokens: 131_072 });
    expect(returned.maxTokensSource).toBe(expectedHookSource);
    expect(resolved).toMatchObject({
      id,
      api: "anthropic-messages",
      baseUrl,
      maxTokens: expectedNumeric,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
    });
    expect(resolved.cost).toEqual(returned.cost);
    expect(resolved.maxTokensSource).toBe(expectedSource);
    const staticRow = structuredClone(apiStaticModels.find((row) => row.id === id));
    assert(staticRow);
    expect(staticRow.maxTokens).toBe(131_072);
    const body = await captureM4Request(apiProvider, resolved, "max", requestLimit);
    expect(body).toMatchObject({
      max_tokens: expectedWire,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
  },
);

it.each<{ id: string; saved: boolean; registered?: boolean; expected: number }>([
  { id: "MiniMax-M3.1-Flash", saved: false, expected: 48_384 },
  { id: "MiniMax-M3.1-Flash", saved: true, expected: 131_072 },
  { id: "MiniMax-M4", saved: false, expected: 131_072 },
  { id: "MiniMax-M3.1-Flash", saved: false, registered: true, expected: 48_384 },
  { id: "MiniMax-M4", saved: false, registered: true, expected: 131_072 },
])(
  "keeps static output origin for $id (saved=$saved, registered=$registered)",
  async ({ id, saved, registered, expected }) => {
    const row = apiStaticModels.find((model) => model.id === id);
    assert(row);
    const api = "anthropic-messages" as const;
    const baseUrl = "https://api.minimax.io/anthropic";
    const provider = { api, baseUrl, models: [row] };
    const contents = JSON.stringify({
      generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
      providers: { minimax: provider },
    });
    const registry = registered
      ? ModelRegistry.inMemory(AuthStorage.inMemory())
      : ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), "/synthetic/static-models.json", {
          modelsJsonContents: null,
          staticProviderConfigs: saved ? undefined : { minimax: provider },
          pluginCatalogs: saved ? [{ pluginId: "minimax", contents }] : [],
          pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
            plugins: [{ id: "minimax", providers: ["minimax"] }],
          }),
        });
    if (registered) {
      const contextWindow = row.contextWindow;
      assert(contextWindow !== undefined);
      const input = row.input;
      assert(input.every((part): part is "text" | "image" => part === "text" || part === "image"));
      const registeredRow = { ...row, contextWindow, input };
      copyModelOutputLimit(row, registeredRow);
      registry.registerProvider("minimax", { ...provider, models: [registeredRow] });
    }
    expect(registry.getError()).toBeUndefined();
    const model = registry.find("minimax", id);
    assert(model);
    expect(model).toMatchObject({ id, api, baseUrl, maxTokens: 131_072 });
    for (const mode of ["off", "max"] as const) {
      expect(await captureM4Request(apiProvider, model, mode)).toMatchObject({
        max_tokens: expected,
      });
    }
    expect(
      JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { minimax: provider },
      }),
    ).toBe(contents);
  },
);
