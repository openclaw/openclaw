import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import {
  capturePluginRegistration,
  registerSingleProviderPlugin,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expectPassthroughReplayPolicy } from "openclaw/plugin-sdk/provider-test-contracts";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { createZeroUsageFixture } from "openclaw/plugin-sdk/test-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import manifest from "./openclaw.plugin.json" with { type: "json" };

it("declares the provider transport so decision rows survive openai-completions routes", () => {
  const provider = manifest.modelCatalog.providers.openrouter;
  expect(provider.api).toBe("openai-completions");
  const decisionsFast = provider.models.find((model) => model.id === "parallel/decisions-fast");
  expect(decisionsFast?.inference?.decision).toBeDefined();
});

const { loadedCapabilities, loadCapabilities, generatedFallback } = vi.hoisted(() => ({
  loadedCapabilities: vi.fn(),
  loadCapabilities: vi.fn(async () => {}),
  generatedFallback: vi.fn<() => "xhigh" | undefined>(),
}));

vi.mock("./model-profiles/deepseek-v4.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/deepseek-v4.generated.js")>();
  return {
    ...actual,
    get OPENROUTER_DEEPSEEK_V4_DEFAULT_THINKING_LEVEL() {
      return generatedFallback() ?? actual.OPENROUTER_DEEPSEEK_V4_DEFAULT_THINKING_LEVEL;
    },
  };
});

vi.mock("openclaw/plugin-sdk/provider-stream-family", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/provider-stream-family")>();
  return {
    ...actual,
    getLoadedOpenRouterModelCapabilities: loadedCapabilities,
    loadOpenRouterModelCapabilities: loadCapabilities,
  };
});

import openrouterPlugin from "./index.js";
import * as openRouterCatalog from "./provider-catalog.js";
import {
  buildOpenrouterProvider,
  isOpenRouterProxyReasoningUnsupportedModel,
} from "./provider-catalog.js";
import { resolveModelProfileClasses, resolveThinkingProfile } from "./provider-policy-api.js";
const API = "https://openrouter.ai/api/v1";
const DEEPSEEK = "deepseek/deepseek-v4-pro";

function runtimeModel(
  id: string,
  overrides: Partial<Parameters<StreamFn>[0]> = {},
): Parameters<StreamFn>[0] {
  return {
    provider: "openrouter",
    id,
    name: id,
    api: "openai-completions",
    baseUrl: API,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
    ...overrides,
  };
}

async function captureStream(params: {
  modelId: string;
  thinkingLevel?: string;
  payload: Record<string, unknown>;
  baseUrl?: string;
  compat?: Parameters<StreamFn>[0]["compat"];
  extraParams?: Record<string, unknown>;
  forwardPayload?: boolean;
}) {
  const provider = await registerSingleProviderPlugin(openrouterPlugin);
  let capturedPayload: Record<string, unknown> | undefined;
  const streamFn = vi.fn((...args: Parameters<StreamFn>): ReturnType<StreamFn> => {
    void args[2]?.onPayload?.(params.payload, args[0]);
    if (!params.forwardPayload) {
      capturedPayload = params.payload;
    }
    return createAssistantMessageEventStream();
  });
  const wrapped = provider.wrapStreamFn?.({
    provider: "openrouter",
    modelId: params.modelId,
    streamFn,
    thinkingLevel: params.thinkingLevel,
    extraParams: params.extraParams,
  } as never);
  void wrapped?.(
    runtimeModel(params.modelId, { baseUrl: params.baseUrl, compat: params.compat ?? {} }) as never,
    { messages: [] },
    params.forwardPayload
      ? { onPayload: (payload) => (capturedPayload = payload as Record<string, unknown>) }
      : {},
  );
  expect(streamFn).toHaveBeenCalledOnce();
  return { payload: capturedPayload, model: streamFn.mock.calls[0]?.[0] };
}

function providerConfig<T>(openrouter: T) {
  return { models: { providers: { openrouter } } };
}

function dynamicContext(modelId: string, preparedRow?: ReturnType<typeof runtimeModel>) {
  return {
    provider: "openrouter",
    modelId,
    modelRegistry: { find: vi.fn(() => preparedRow ?? null) } as never,
  };
}

function doneStream() {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({
      type: "done",
      reason: "stop",
      message: {
        role: "assistant",
        api: "openai-completions",
        provider: "openrouter",
        model: "openrouter/auto",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        timestamp: Date.now(),
      } as never,
    });
  });
  return stream;
}

async function capturePayload(
  modelId: string,
  thinkingLevel: string | undefined,
  payload: Record<string, unknown>,
  options: Omit<Parameters<typeof captureStream>[0], "modelId" | "thinkingLevel" | "payload"> = {},
) {
  return (await captureStream({ modelId, thinkingLevel, payload, ...options })).payload;
}

function hookContext(modelId: string) {
  return { provider: "openrouter", modelApi: "openai-completions", modelId };
}
describe("openrouter provider hooks", () => {
  it.each([
    { baseUrl: "https://openrouter.ai/v1/", suffix: "" },
    { baseUrl: "https://custom.openrouter.test/api/v1", suffix: "-preview" },
  ])("registers image models for $baseUrl", ({ baseUrl, suffix }) => {
    const { imageGenerationProviders } = capturePluginRegistration({
      ...openrouterPlugin,
      config: { models: { providers: { openrouter: { baseUrl, models: [] } } } },
    });
    const flash = `google/gemini-3.1-flash-image${suffix}`;
    expect(imageGenerationProviders).toMatchObject([
      {
        defaultModel: flash,
        models: [
          ...(suffix ? [] : ["google/gemini-3.1-flash-image", "google/gemini-3-pro-image"]),
          "google/gemini-3.1-flash-image-preview",
          "google/gemini-3-pro-image-preview",
          "openai/gpt-5.4-image-2",
        ],
      },
    ]);
  });

  it("registers OAuth and API-key auth methods", async () => {
    const provider = await registerSingleProviderPlugin(openrouterPlugin);
    const authFields = [
      "provider",
      "method",
      "choiceId",
      "choiceLabel",
      "choiceHint",
      "groupId",
      "groupLabel",
      "groupHint",
      "onboardingScopes",
      "onboardingFeatured",
    ] as const;
    const selectChoice = (choice: Partial<Record<(typeof authFields)[number], unknown>>) =>
      Object.fromEntries(authFields.map((key) => [key, choice[key]]));
    const manifestChoices = manifest.providerAuthChoices.map(selectChoice);

    expect(
      provider.auth.map((method) => ({
        id: method.id,
        kind: method.kind,
        choiceId: method.wizard?.choiceId,
      })),
    ).toEqual([
      { id: "api-key", kind: "api_key", choiceId: "openrouter-api-key" },
      { id: "oauth", kind: "oauth", choiceId: "openrouter-oauth" },
      { id: "free", kind: "oauth", choiceId: "openrouter-free" },
    ]);
    expect(
      provider.auth.map((method) =>
        selectChoice({ ...method.wizard, provider: provider.id, method: method.id }),
      ),
    ).toEqual(manifestChoices);

    const bareProviderChoice = resolveProviderPluginChoice({
      providers: [provider],
      choice: "openrouter",
    });
    const oauthChoice = resolveProviderPluginChoice({
      providers: [provider],
      choice: "openrouter-oauth",
    });

    expect(bareProviderChoice?.method.id).toBe("api-key");
    expect(oauthChoice?.method.id).toBe("oauth");
  });

  it("bundles the canonical auto router and current Kimi models", () => {
    const models = buildOpenrouterProvider().models ?? [];
    const ids = models.map((model) => model.id);
    expect(ids).toEqual(expect.arrayContaining(["moonshotai/kimi-k2.6", "moonshotai/kimi-k2.5"]));
    expect(ids).not.toContain("auto");
    expect(models.find((model) => model.id === "openrouter/auto")?.reasoning).toBe(true);
  });

  let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
  beforeEach(async () => {
    generatedFallback.mockReset();
    loadedCapabilities.mockReset();
    loadCapabilities.mockClear();
    provider = await registerSingleProviderPlugin(openrouterPlugin);
  });

  it("forwards configured proxy destination and request policy into authenticated catalog discovery", async () => {
    const configuredProvider = {
      apiKey: "synthetic-private-proxy-key",
      baseUrl: "https://private.example.invalid/router/v1///",
      request: { headers: { "X-Private-Proxy-Tenant": "synthetic-tenant" } },
      models: [],
    };
    const catalogSpy = vi
      .spyOn(openRouterCatalog, "buildOpenrouterLiveProvider")
      .mockResolvedValue(buildOpenrouterProvider());

    try {
      await provider.catalog?.run({
        config: providerConfig(configuredProvider),
        resolveProviderApiKey: () => ({
          apiKey: "OPENROUTER_API_KEY",
          discoveryApiKey: "synthetic-private-proxy-key",
        }),
      } as never);

      expect(catalogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: configuredProvider.baseUrl,
          request: configuredProvider.request,
        }),
      );
    } finally {
      catalogSpy.mockRestore();
    }
  });

  it("keeps dynamic proxy models on their configured credential destination", async () => {
    const model = provider.resolveDynamicModel?.({
      ...dynamicContext("private/unknown-model"),
      providerConfig: { baseUrl: "https://private.example.invalid/router/v1///" },
    } as never);

    expect(model?.baseUrl).toBe("https://private.example.invalid/router/v1");
  });

  it("resolves dynamic proxy destinations from canonical provider config when runtime config is absent", async () => {
    const model = provider.resolveDynamicModel?.({
      ...dynamicContext("private/unknown-model"),
      config: providerConfig({ baseUrl: "https://private.example.invalid/router/v1/", models: [] }),
    } as never);

    expect(model?.baseUrl).toBe("https://private.example.invalid/router/v1");
  });

  it("does not start authenticated catalog discovery when no credential exists", async () => {
    const catalogSpy = vi.spyOn(openRouterCatalog, "buildOpenrouterLiveProvider");

    try {
      await expect(
        provider.catalog?.run({
          config: providerConfig({ baseUrl: "https://private.example.invalid/v1", models: [] }),
          resolveProviderApiKey: () => ({}),
        } as never),
      ).resolves.toBeNull();
      expect(catalogSpy).not.toHaveBeenCalled();
    } finally {
      catalogSpy.mockRestore();
    }
  });

  it.each([
    { suffix: "nitro", prepared: false },
    { suffix: "nitro", prepared: false, alias: "deepseek-v4-flash" },
    { suffix: "floor:exacto", prepared: true, alias: "deepseek-v4-pro" },
    { suffix: "nitro", prepared: true },
    { suffix: "floor:exacto", prepared: false },
    { suffix: "floor:exacto", prepared: true },
  ])(
    "resolves routing variants from the base catalog row %#",
    async ({ suffix, prepared, alias }) => {
      const catalogId = alias ? `deepseek/${alias}` : "acme/vision-model";
      loadedCapabilities.mockReset();
      loadCapabilities.mockClear();
      loadedCapabilities.mockImplementation((id: string) =>
        id === catalogId
          ? {
              name: "Vision model",
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 456_789,
              maxTokens: 23_456,
            }
          : undefined,
      );
      const modelId = `openrouter/${alias ?? catalogId}:${suffix}`;
      const context = dynamicContext(modelId, prepared ? runtimeModel(modelId) : undefined);

      await provider.prepareDynamicModel?.(context);
      const model = provider.resolveDynamicModel?.(context);

      expect(loadCapabilities).toHaveBeenCalledWith(catalogId);
      expect(model).toMatchObject({
        id: modelId,
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 456_789,
        maxTokens: 23_456,
      });
    },
  );

  it("normalizes OpenRouter API ids before capability loading and lookup", async () => {
    loadedCapabilities.mockReset();
    loadCapabilities.mockClear();
    loadedCapabilities.mockReturnValue({
      name: "Claude Sonnet 4.6",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["high", "low"] },
      thinkingLevelMap: { off: null },
      input: ["text", "image"],
      supportsTools: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
    const modelId = "openrouter/anthropic/claude-sonnet-4.6";
    const context = dynamicContext(modelId);

    await provider.prepareDynamicModel?.(context);
    const model = provider.resolveDynamicModel?.(context);

    expect(loadCapabilities).toHaveBeenCalledWith("anthropic/claude-sonnet-4.6");
    expect(loadedCapabilities).toHaveBeenCalledWith("anthropic/claude-sonnet-4.6");
    expect(model).toMatchObject({
      id: modelId,
      name: "Claude Sonnet 4.6",
      reasoning: true,
      input: ["text", "image"],
      compat: { supportsTools: true, supportedReasoningEfforts: ["high", "low"] },
      thinkingLevelMap: { off: null },
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
  });

  it("keeps the prepared registry row when capabilities failed to load", async () => {
    loadedCapabilities.mockReset();
    loadedCapabilities.mockReturnValue(undefined);
    const preparedRow = {
      id: "acme/effort-model",
      reasoning: true,
      input: ["text", "image"],
      compat: { supportedReasoningEfforts: ["high", "medium", "low"] },
    };
    const modelId = "acme/effort-model";

    const withPreparedRow = provider.resolveDynamicModel?.({
      provider: "openrouter",
      modelId,
      modelRegistry: { find: vi.fn(() => preparedRow) },
    } as never);
    expect(withPreparedRow).toBeUndefined();

    const withoutPreparedRow = provider.resolveDynamicModel?.({
      provider: "openrouter",
      modelId,
      modelRegistry: { find: vi.fn(() => null) },
    } as never);
    expect(withoutPreparedRow).toMatchObject({ id: modelId, api: "openai-completions" });
  });

  it.each([
    "typesafe/jev-1.13",
    "typesafe/jev-1.14",
    "openrouter/~typesafe/jev-latest",
    "parallel/decisions-fast",
    "openrouter/parallel/decisions-fast:free",
  ])("keeps %s out of dynamic chat resolution", async (modelId) => {
    loadedCapabilities.mockClear();
    loadCapabilities.mockClear();
    const jevProvider = await registerSingleProviderPlugin(openrouterPlugin);
    const context = dynamicContext(modelId);

    await jevProvider.prepareDynamicModel?.(context);
    expect(jevProvider.resolveDynamicModel?.(context)).toBeUndefined();
    expect(loadCapabilities).not.toHaveBeenCalled();
    expect(loadedCapabilities).not.toHaveBeenCalled();
  });

  it("keeps stale Hunter Alpha configs out of OpenRouter proxy reasoning", () => {
    expect(isOpenRouterProxyReasoningUnsupportedModel("openrouter/hunter-alpha")).toBe(true);
    expect(isOpenRouterProxyReasoningUnsupportedModel("openrouter/hunter-alpha:free")).toBe(true);
    expect(isOpenRouterProxyReasoningUnsupportedModel("openrouter/healer-alpha")).toBe(false);
  });

  it("owns passthrough-gemini replay policy for Gemini-backed models", async () => {
    await expectPassthroughReplayPolicy({
      plugin: openrouterPlugin,
      providerId: "openrouter",
      modelId: "gemini-2.5-pro",
      sanitizeThoughtSignatures: true,
    });
    await expectPassthroughReplayPolicy({
      plugin: openrouterPlugin,
      providerId: "openrouter",
      modelId: "openai/gpt-5.4",
    });
  });

  describe("OpenRouter Mistral tool_call_id strict9 (#58012)", () => {
    it.each([
      ["unprefixed Mistral", "mistral-large-latest"],
      ["unprefixed Codestral", "codestral-latest"],
      ["unprefixed Devstral", "devstral-small-latest"],
      ["bare mistralai prefix", "mistralai/mistral-large-latest"],
      ["nested openrouter/mistralai", "openrouter/mistralai/mistral-small"],
      ["bare mistral provider prefix", "mistral/mistral-medium"],
    ])("applies strict9 sanitisation for %s", async (_label, modelId) => {
      const policy = provider.buildReplayPolicy?.(hookContext(modelId));

      expect(policy?.sanitizeToolCallIds).toBe(true);
      expect(policy?.toolCallIdMode).toBe("strict9");
    });

    it.each([
      ["Gemini", "gemini-2.5-pro"],
      ["OpenAI", "openai/gpt-5.4"],
      ["Anthropic", "anthropic/claude-sonnet-4-6"],
      ["DeepSeek", "deepseek/deepseek-v4-flash"],
    ])("keeps passthrough policy for %s (no strict9)", async (_label, modelId) => {
      const policy = provider.buildReplayPolicy?.(hookContext(modelId));

      expect(policy?.sanitizeToolCallIds).toBeUndefined();
      expect(policy?.toolCallIdMode).toBeUndefined();
    });
  });

  it("owns native reasoning output mode", async () => {
    expect(provider.resolveReasoningOutputMode?.(hookContext("openai/gpt-5.4"))).toBe("native");
  });

  it("exposes DeepSeek V4 thinking levels through the lightweight policy artifact", () => {
    const profile = resolveThinkingProfile({
      provider: "openrouter",
      modelId: "openrouter/deepseek/deepseek-v4-pro",
    });
    expect(profile?.levels.map((level) => level.id)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(profile?.defaultLevel).toBe("high");
    expect(resolveThinkingProfile({ provider: "openrouter", modelId: "openai/gpt-5.4" })).toBe(
      undefined,
    );
  });

  it("shares V4 family classification without erasing or duplicating classes", () => {
    const context = {
      provider: "openrouter",
      modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017:nitro",
      runtime: "embedded",
      task: "chat" as const,
      classes: ["caller-class"],
    };
    const classes = ["caller-class", "openclaw:openrouter-deepseek-v4"];
    expect(resolveModelProfileClasses(context)).toEqual(classes);
    expect(provider.resolveModelProfileClasses?.(context)).toEqual(classes);
    expect(resolveModelProfileClasses({ ...context, classes })).toEqual(classes);
    const overlap = {
      ...context,
      modelId: "deepseek/deepseek-v4-flash:gpt-5",
      classes: ["openclaw:gpt-5-prompt"],
    };
    expect(resolveModelProfileClasses(overlap)).toBeUndefined();
    expect(provider.resolveModelProfileClasses?.(overlap)).toBeUndefined();
    expect(
      resolveModelProfileClasses({ ...context, modelId: "deepseek/deepseek-v4-flash-vision-exp" }),
    ).toBeUndefined();
  });

  it("leaves refreshed catalog effort and mandatory reasoning ahead of the fallback", () => {
    const context = {
      provider: "openrouter",
      modelId: DEEPSEEK,
      api: "openai-completions",
      baseUrl: API,
      agentRuntime: "openclaw",
      modelProfileDefaultThinkingLevel: "xhigh" as const,
    };
    expect(resolveThinkingProfile(context)).toMatchObject({ requestedDefaultLevel: "xhigh" });
    expect(provider.resolveThinkingProfile?.(context)).toMatchObject({
      requestedDefaultLevel: "xhigh",
    });
    loadedCapabilities.mockReturnValue({
      compat: { supportedReasoningEfforts: ["medium", "high"] },
      thinkingLevelMap: { off: null },
    });
    expect(
      provider.resolveThinkingProfile?.({
        ...context,
        catalogReasoningEfforts: true,
        compat: { supportedReasoningEfforts: ["high"] },
      }),
    ).toEqual({ levels: [{ id: "medium" }, { id: "high" }], defaultLevel: "medium" });
    expect(
      provider.resolveThinkingProfile?.({
        ...context,
        compat: { supportsReasoningEffort: false },
        thinkingLevelMap: { off: null },
      }),
    ).toEqual({ levels: [{ id: "low", label: "always on" }] });
  });

  it("canonicalizes stale OpenRouter /v1 config and runtime metadata", async () => {
    const normalizedConfig = provider.normalizeConfig?.({
      provider: "openrouter",
      providerConfig: {
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/v1/",
        models: [],
      },
    } as never);
    expect(normalizedConfig?.baseUrl).toBe(API);

    const auto = runtimeModel("openrouter/auto", { name: "OpenRouter Auto", reasoning: false });
    for (const [model, expected] of [
      [runtimeModel("openai/gpt-5.4", { baseUrl: "https://openrouter.ai/v1" }), { baseUrl: API }],
      [
        runtimeModel("openrouter/hunter-alpha", {
          name: "Hunter Alpha",
          input: ["text"],
          contextWindow: 1_048_576,
          maxTokens: 65_536,
        }),
        { id: "openrouter/hunter-alpha", reasoning: false },
      ],
      [
        runtimeModel("openrouter/anthropic/claude-sonnet-4.6", {
          name: "anthropic/claude-sonnet-4.6",
        }),
        { id: "anthropic/claude-sonnet-4.6" },
      ],
      [auto, undefined],
      [{ ...auto, id: "openrouter/openrouter/auto" }, { id: "openrouter/auto" }],
    ] as const) {
      const normalized = provider.normalizeResolvedModel?.({
        provider: "openrouter",
        modelId: model.id,
        model,
      });
      if (expected) {
        expect(normalized).toMatchObject(expected);
      } else {
        expect(normalized).toBeUndefined();
      }
    }

    expect(
      provider.normalizeTransport?.({
        provider: "openrouter",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/v1",
      } as never),
    ).toEqual({ api: "openai-completions", baseUrl: API });
  });

  it("injects provider routing into compat before applying stream wrappers", async () => {
    const { payload, model } = await captureStream({
      modelId: "openai/gpt-5.4",
      extraParams: { provider: { order: ["moonshot"] } },
      thinkingLevel: "high",
      payload: {},
    });
    expect(model?.compat).toMatchObject({ openRouterRouting: { order: ["moonshot"] } });
    expect(payload?.provider).toEqual({ order: ["moonshot"] });
  });

  it("forwards resolved API keys as explicit OpenRouter auth headers", async () => {
    const baseStreamFn = vi.fn((..._args: unknown[]) => doneStream());

    const wrapped = provider.wrapStreamFn?.({
      provider: "openrouter",
      modelId: "openrouter/auto",
      streamFn: baseStreamFn,
    } as never);
    if (!wrapped) {
      throw new Error("expected OpenRouter wrapper");
    }

    const stream = await wrapped(
      runtimeModel("openrouter/auto", { compat: {} }),
      { messages: [] } as never,
      { apiKey: "or-test-key" } as never,
    );
    await stream.result();

    expect(baseStreamFn).toHaveBeenCalledOnce();
    const options = baseStreamFn.mock.calls[0]?.[2] as { headers?: HeadersInit } | undefined;
    const headers = new Headers(options?.headers);
    expect(headers.get("authorization")).toBe("Bearer or-test-key");
  });

  it("merges resolved OpenRouter model params into transport params", async () => {
    const patch = provider.extraParamsForTransport?.({
      config: {
        models: {
          providers: {
            openrouter: { params: { provider: { sort: "price", data_collection: "deny" } } },
          },
        },
      },
      provider: "openrouter",
      modelId: "openai/gpt-5.4",
      extraParams: {
        provider: { sort: "latency", require_parameters: true },
        temperature: 0.2,
        extraBody: { top_k: 3 },
        chat_template_kwargs: { enable_thinking: false },
      },
      model: {
        provider: "openrouter",
        api: "openai-completions",
        id: "openai/gpt-5.4",
        params: {
          responseCache: true,
          extra_body: { top_k: 10 },
          chatTemplateKwargs: { enable_thinking: true },
          provider: { order: ["openai"], constructor: "ignored" },
        },
      },
      transport: "sse",
    } as never)?.patch;

    expect(patch?.responseCache).toBe(true);
    expect(patch?.temperature).toBe(0.2);
    expect(patch?.extra_body).toEqual({ top_k: 3 });
    expect(patch?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(patch?.provider).toEqual({
      sort: "latency",
      data_collection: "deny",
      order: ["openai"],
      require_parameters: true,
    });
  });

  it("does not inject OpenRouter reasoning for Hunter Alpha", async () => {
    const capturedPayload = await capturePayload(
      "openrouter/hunter-alpha",
      "high",
      {},
      { forwardPayload: true },
    );
    expect(capturedPayload).toStrictEqual({});
  });

  it("uses OpenRouter reasoning for DeepSeek V4 replay turns", async () => {
    const capturedPayload = await capturePayload(
      "deepseek/deepseek-v4-flash",
      "xhigh",
      {
        messages: [
          { role: "user", content: "read file" },
          { role: "assistant", tool_calls: [{ id: "call_1", type: "function" }] },
          { role: "tool", content: "ok" },
          { role: "assistant", content: "done" },
        ],
      },
      { baseUrl: API },
    );
    expect(capturedPayload?.reasoning).toEqual({ effort: "xhigh" });
    expect(capturedPayload).not.toHaveProperty("thinking");
    expect(capturedPayload).not.toHaveProperty("reasoning_effort");
    expect(capturedPayload?.messages).toEqual([
      { role: "user", content: "read file" },
      {
        role: "assistant",
        tool_calls: [{ id: "call_1", type: "function" }],
      },
      { role: "tool", content: "ok" },
      { role: "assistant", content: "done", reasoning_content: "" },
    ]);
  });

  it("clamps OpenRouter DeepSeek V4 reasoning.effort to supported OpenRouter values", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    for (const thinkingLevel of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      const payload = { reasoning: { effort: "high" }, messages: [] };
      await capturePayload("openrouter/deepseek/deepseek-v4-pro", thinkingLevel, payload, {
        baseUrl: API,
      });
      payloads.push(payload);
    }

    expect(payloads.map((payload) => (payload.reasoning as { effort?: unknown }).effort)).toEqual([
      "high",
      "high",
      "high",
      "high",
      "xhigh",
      "xhigh",
    ]);
    for (const payload of payloads) {
      expect(payload).not.toHaveProperty("thinking");
      expect(payload).not.toHaveProperty("reasoning_effort");
    }
  });

  it("recognizes full OpenRouter DeepSeek V4 refs but skips custom proxy routes", async () => {
    const messages = [{ role: "assistant", tool_calls: [{ id: "call_1", type: "function" }] }];
    const fullRef = await capturePayload(
      "openrouter/deepseek/deepseek-v4-pro",
      "high",
      { messages: structuredClone(messages) },
      { baseUrl: API },
    );
    const customRoute = await capturePayload(
      DEEPSEEK,
      "high",
      { messages: structuredClone(messages) },
      { baseUrl: "https://proxy.example.com/v1" },
    );
    expect(fullRef?.messages).toEqual(messages);
    expect(customRoute?.messages).toEqual(messages);
  });

  it("keeps OpenRouter-routed Anthropic tool-use assistant messages when reasoning is enabled", async () => {
    const messages = [
      { role: "user", content: "Use the tool." },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: {} }],
      },
    ];
    const capturedPayload = await capturePayload(
      "anthropic/claude-opus-4.6",
      "high",
      { messages: [...messages] },
      { baseUrl: API },
    );
    expect(capturedPayload?.messages).toEqual(messages);
    expect(capturedPayload?.reasoning).toEqual({ effort: "high" });
  });

  it("keeps OpenRouter Anthropic prefill when reasoning is disabled or the route is custom", async () => {
    const messages = [
      { role: "user", content: "Return JSON." },
      { role: "assistant", content: "{" },
    ];
    const disabled = await capturePayload(
      "anthropic/claude-opus-4.6",
      "off",
      { messages: [...messages] },
      { baseUrl: API },
    );
    const customRoute = await capturePayload(
      "anthropic/claude-opus-4.6",
      "high",
      { messages: [...messages] },
      { baseUrl: "https://proxy.example.com/v1" },
    );
    expect(disabled?.messages).toHaveLength(2);
    expect(disabled).not.toHaveProperty("reasoning");
    expect(customRoute?.messages).toHaveLength(2);
    expect(customRoute?.reasoning).toEqual({ effort: "high" });
  });

  it("removes OpenRouter Anthropic prefill when reasoning is omitted and the model rejects prefill", async () => {
    const messages = [
      { role: "user", content: "Say hi." },
      { role: "assistant", content: "Hi, I am" },
    ];
    const payload = await capturePayload(
      "anthropic/claude-sonnet-5.5",
      "off",
      { messages: [...messages] },
      { baseUrl: API },
    );
    expect(payload?.messages).toEqual([messages[0]]);
    expect(payload).not.toHaveProperty("reasoning");
  });

  function deepSeekModel(compat: Parameters<StreamFn>[0]["compat"] = {}): Parameters<StreamFn>[0] {
    return runtimeModel(DEEPSEEK, {
      api: "openclaw-provider-simple:synthetic",
      input: ["text"],
      compat,
      contextWindow: 100_000,
      maxTokens: 4096,
    });
  }

  function captureCompletion(requests: Record<string, unknown>[]): StreamFn {
    return async (model, context, options) => {
      const payload = buildOpenAICompletionsParams(
        { ...model, api: "openai-completions" },
        context,
        options,
      );
      await options?.onPayload?.(payload, model);
      requests.push(payload);
      return createAssistantMessageEventStream();
    };
  }

  function standalone(
    model: Parameters<StreamFn>[0],
    thinkingLevel?: Parameters<
      NonNullable<typeof provider.wrapSimpleCompletionStreamFn>
    >[0]["thinkingLevel"],
  ) {
    const requests: Record<string, unknown>[] = [];
    const wrapped = provider.wrapSimpleCompletionStreamFn?.({
      provider: "openrouter",
      modelId: model.id,
      model,
      sourceApi: "openai-completions",
      thinkingLevel,
      streamFn: captureCompletion(requests),
    });
    expect(wrapped).toBeTypeOf("function");
    if (!wrapped) {
      throw new Error("Missing standalone wrapper");
    }
    return {
      requests,
      send: (context: Parameters<StreamFn>[1], options?: Parameters<StreamFn>[2]) =>
        wrapped(model, context, options),
    };
  }

  async function captureProviderPayload(
    modelId: string,
    thinkingLevel: string | undefined,
    payload: Record<string, unknown>,
    compat: Parameters<StreamFn>[0]["compat"] = {},
  ) {
    await capturePayload(modelId, thinkingLevel, payload, {
      compat,
      baseUrl: API,
    });
    return payload;
  }

  describe("OpenRouter chat owner invariants", () => {
    it.each([false, true])(
      "reads each request's DeepSeek effort from one wrapper (catalog efforts=%s)",
      async (hasEffortMetadata) => {
        const model = deepSeekModel(
          hasEffortMetadata ? { supportedReasoningEfforts: ["none", "high", "xhigh"] } : {},
        );
        const { requests, send } = standalone(model);
        for (const reasoning of ["off", "max", undefined] as const) {
          await send({ messages: [] }, { reasoning });
        }
        expect(requests.map((request) => request.reasoning)).toEqual([
          { effort: "none" },
          { effort: "xhigh" },
          { effort: "high" },
        ]);
      },
    );

    it("uses the generated V4 fallback only for omitted standalone effort", async () => {
      generatedFallback.mockReturnValue("xhigh");
      const raw = standalone(deepSeekModel());
      await raw.send({ messages: [] });
      await raw.send({ messages: [] }, { reasoning: "off" });
      const selected = standalone(deepSeekModel(), "high");
      await selected.send({ messages: [] });
      const listed = standalone(deepSeekModel({ supportedReasoningEfforts: ["high"] }));
      await listed.send({ messages: [] });
      expect(raw.requests.map((request) => request.reasoning)).toEqual([
        { effort: "xhigh" },
        { effort: "none" },
      ]);
      expect(selected.requests[0]?.reasoning).toEqual({ effort: "high" });
      expect(listed.requests[0]?.reasoning).toEqual({ effort: "high" });
    });

    it("preserves default-on DeepSeek replay when effort is omitted", async () => {
      const payload = await captureProviderPayload(
        DEEPSEEK,
        undefined,
        {
          messages: [
            {
              role: "assistant",
              content: "Earlier answer",
              reasoning_content: "Synthetic reasoning",
            },
          ],
        },
        { supportedReasoningEfforts: ["none", "high", "xhigh"] },
      );
      expect(payload).not.toHaveProperty("reasoning");
      expect(payload.messages).toEqual([
        { role: "assistant", content: "Earlier answer", reasoning_content: "Synthetic reasoning" },
      ]);
    });

    it.each(["auto", "openrouter/auto"])(
      "omits automatic reasoning injection for %s standalone completions",
      async (modelId) => {
        const model = runtimeModel(modelId, {
          api: "openclaw-provider-simple:synthetic",
          reasoning: false,
        });
        const { requests, send } = standalone(model, "high");
        await send({ messages: [] }, { reasoning: "high" });
        const payload = requests[0];
        expect(payload?.model).toBe(modelId);
        expect(payload).not.toHaveProperty("reasoning");
        expect(payload).not.toHaveProperty("reasoning_effort");
      },
    );

    it.each(["off", "high"] as const)(
      "applies %s DeepSeek replay policy through standalone completion",
      async (thinkingLevel) => {
        const model: Parameters<StreamFn>[0] = {
          ...deepSeekModel({ supportedReasoningEfforts: ["none", "high", "xhigh"] }),
          thinkingLevelMap: { off: "none" },
        };
        const { requests, send } = standalone(model, thinkingLevel);
        await send(
          {
            messages: [
              { role: "user", content: "Start the fixture.", timestamp: 1 },
              {
                role: "assistant",
                provider: "openrouter",
                model: model.id,
                api: "openai-completions",
                content:
                  thinkingLevel === "off"
                    ? [
                        {
                          type: "thinking",
                          thinking: "earlier reasoning",
                          thinkingSignature: "reasoning_content",
                        },
                        { type: "text", text: "Ready." },
                      ]
                    : [{ type: "text", text: "Ready." }],
                usage: createZeroUsageFixture(),
                stopReason: "stop",
                timestamp: 2,
              },
              { role: "user", content: "Continue the fixture.", timestamp: 3 },
            ],
          },
          { reasoning: thinkingLevel },
        );

        expect(requests[0]?.reasoning).toEqual({
          effort: thinkingLevel === "off" ? "none" : "high",
        });
        expect(requests[0]).not.toHaveProperty("thinking");
        expect(requests[0]).not.toHaveProperty("reasoning_effort");
        expect(requests[0]?.messages).toEqual(
          expect.arrayContaining([
            thinkingLevel === "off"
              ? { role: "assistant", content: "Ready." }
              : { role: "assistant", content: "Ready.", reasoning_content: "" },
          ]),
        );
      },
    );

    it("removes unsupported assistant prefill when the provider reasoning object disables reasoning", async () => {
      const payload = await captureProviderPayload("anthropic/claude-opus-5", "off", {
        reasoning: { enabled: false },
        messages: [
          { role: "user", content: "Return JSON." },
          { role: "assistant", content: "{" },
        ],
      });

      expect(payload.messages).toEqual([{ role: "user", content: "Return JSON." }]);
      expect(payload.reasoning).toEqual({ enabled: false });
    });

    it.each(["~anthropic/claude-opus-latest", "openrouter/~anthropic/claude-opus-latest"])(
      "removes unsupported assistant prefill for reasoning model alias %s",
      async (modelId) => {
        const payload = await captureProviderPayload(modelId, "high", {
          reasoning: { effort: "high" },
          messages: [
            { role: "user", content: "Continue." },
            { role: "assistant", content: "{" },
          ],
        });

        expect(payload.messages).toEqual([{ role: "user", content: "Continue." }]);
        expect(payload.reasoning).toEqual({ effort: "high" });
      },
    );

    it("recognizes the live dated DeepSeek V4 model in its owner thinking profile", async () => {
      expect(
        provider.resolveThinkingProfile?.({
          provider: "openrouter",
          modelId: "deepseek/deepseek-v4-flash-0731",
        } as never),
      ).toMatchObject({ defaultLevel: "high" });
    });

    it.each(["deepseek/deepseek-v4-flash-0731", "deepseek/deepseek-v4.1-flash-1017"])(
      "backfills reasoning replay for dated model %s",
      async (modelId) => {
        const payload = await captureProviderPayload(modelId, "high", {
          messages: [{ role: "assistant", content: "done" }],
        });

        expect(payload.reasoning).toEqual({ effort: "high" });
        expect(payload.messages).toEqual([
          { role: "assistant", content: "done", reasoning_content: "" },
        ]);
      },
    );
  });

  function resolveContribution(agents: OpenClawConfig["agents"], agentId?: string) {
    return provider.resolveSystemPromptContribution?.({
      provider: "openrouter",
      modelId: "openrouter/fusion",
      promptMode: "full",
      config: { agents },
      agentId,
    });
  }

  function fusionModels(fields: Record<string, unknown>, key = "openrouter/fusion") {
    return { [key]: modelEntry(fusionBody(fields)) };
  }
  function modelEntry(extraBody: Record<string, unknown>) {
    return { params: { extraBody } };
  }
  function fusionBody(fields: Record<string, unknown>) {
    return { plugins: [{ id: "fusion", ...fields }] };
  }

  it("keeps bounded Fusion model IDs on valid UTF-16 boundaries", () => {
    const boundaryModelId = `${"a".repeat(255)}😀tail`;
    const contribution = resolveContribution({
      defaults: {
        models: fusionModels(
          { analysis_models: [boundaryModelId], model: boundaryModelId },
          "openrouter/openrouter/fusion",
        ),
      },
    });

    expect(contribution?.dynamicSuffix).toContain(`Analysis models: ${"a".repeat(255)}.`);
    expect(contribution?.dynamicSuffix).toContain(`Final Fusion model: ${"a".repeat(255)}.`);
  });

  it("matches transport alias precedence for Fusion extra body", () => {
    const contribution = resolveContribution({
      defaults: {
        params: { extra_body: fusionBody({ analysis_models: ["analysis/a"] }) },
        models: fusionModels({ analysis_models: ["analysis/b"] }),
      },
    });

    expect(contribution?.dynamicSuffix).toContain("Analysis models: analysis/b.");
    expect(contribution?.dynamicSuffix).not.toContain("analysis/a");
  });

  it("keeps same-layer extra_body precedence when disabling Fusion", () => {
    expect(
      resolveContribution({
        defaults: {
          params: {
            extra_body: fusionBody({ enabled: false }),
            extraBody: fusionBody({ model: "other/model" }),
          },
        },
      }),
    ).toBeUndefined();
  });

  it("reads per-agent Fusion config from the canonical agent roster", () => {
    const contribution = resolveContribution(
      { entries: { reviewer: modelEntry(fusionBody({ analysis_models: ["analysis/b"] })) } },
      "reviewer",
    );

    expect(contribution?.dynamicSuffix).toContain("Analysis models: analysis/b.");
  });

  it("uses the bound agent's model-specific Fusion configuration", () => {
    const contribution = resolveContribution(
      {
        defaults: { models: fusionModels({ model: "default/model" }) },
        entries: {
          reviewer: {
            models: fusionModels({ model: "reviewer/model" }, "openrouter/openrouter/fusion"),
          },
        },
      },
      "reviewer",
    );

    expect(contribution?.dynamicSuffix).toContain("Final Fusion model: reviewer/model.");
    expect(contribution?.dynamicSuffix).not.toContain("default/model");
  });

  it.each([
    {
      metadata: { private: "do-not-render" },
      plugins: [{ id: "not-fusion", model: "private-model" }],
    },
    fusionBody({ enabled: false, analysis_models: ["analysis/b"], model: "final/model" }),
  ])("omits non-Fusion and disabled extraBody from the prompt: %j", (extraBody) => {
    const contribution = resolveContribution({
      defaults: { models: { "openrouter/openrouter/fusion": modelEntry(extraBody) } },
    });

    expect(contribution).toBeUndefined();
  });
});

it.each([
  ["google/gemini-helium", true],
  ["~google/gemini-helium-latest", true],
  ["google/gemini-4-neon:batch", true],
  ["google/gemini-3.1-pro-preview", true],
  ["google/gemini-2.5-flash-lite", true],
  ["google/gemini-2.0-flash-001", false],
  ["google/gemini-pro-1.5", false],
  ["google/gemini-pro", false],
  ["google/gemini-pro:nitro", false],
  ["google/gemini-flash-1.5:free", false],
  ["google/gemma-3-27b-it", false],
] as const)("arms cache-TTL pruning for %s: %s", async (modelId, expected) => {
  const provider = await registerSingleProviderPlugin(openrouterPlugin);
  expect(provider.isCacheTtlEligible?.({ provider: "openrouter", modelId })).toBe(expected);
});
