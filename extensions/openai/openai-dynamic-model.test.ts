import { calculateCost } from "openclaw/plugin-sdk/llm";
import type {
  ProviderResolveDynamicModelContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIProvider } from "./openai-provider.js";

function modelRegistry(
  models: ProviderRuntimeModel[] = [],
): ProviderResolveDynamicModelContext["modelRegistry"] {
  return {
    find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
    getAll: () => models,
    getAvailable: () => models,
    hasConfiguredAuth: () => false,
  };
}

const preferredModels = [
  { id: "gpt-5.6", cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 } },
  { id: "gpt-5.6-sol", cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 } },
  { id: "gpt-5.6-terra", cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 } },
  { id: "gpt-5.6-luna", cost: { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 1.25 } },
  { id: "gpt-5.5", cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 } },
  { id: "gpt-5.5-pro", cost: { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 } },
];

describe("OpenAI dynamic model capabilities", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("resolves GPT-6.1 Terra for the OpenClaw runtime without prior discovery", () => {
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: "gpt-6.1-terra",
      agentRuntimeId: "openclaw",
      modelRegistry: modelRegistry(),
    });

    expect(model).toMatchObject({
      id: "gpt-6.1-terra",
      api: "openai-responses",
      input: ["text", "image"],
      contextWindow: 1_050_000,
      contextTokens: 272_000,
      maxTokens: 128_000,
      thinkingLevelMap: { off: "none", minimal: "low" },
      compat: {
        defaultThinkingLevel: "medium",
        supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        supportsTemperature: false,
      },
    });
  });

  it.each([
    {
      id: "gpt-6.1-terra",
      promptTokens: 272_000,
      inputRate: 1,
      output: 0.005,
      cacheRead: 0.000025,
      cacheWrite: 0.000625,
    },
    {
      id: "gpt-6.1-terra",
      promptTokens: 272_001,
      inputRate: 2,
      output: 0.0075,
      cacheRead: 0.00005,
      cacheWrite: 0.00125,
    },
    {
      id: "gpt-6-astra",
      promptTokens: 272_000,
      inputRate: 10,
      output: 0.05,
      cacheRead: 0.0005,
      cacheWrite: 0.00625,
    },
    {
      id: "gpt-6-astra",
      promptTokens: 272_001,
      inputRate: 20,
      output: 0.075,
      cacheRead: 0.001,
      cacheWrite: 0.0125,
    },
    {
      id: "gpt-6.1-sol",
      promptTokens: 272_000,
      inputRate: 2,
      output: 0.01,
      cacheRead: 0.00005,
      cacheWrite: 0.00125,
    },
    {
      id: "gpt-6.1-sol",
      promptTokens: 272_001,
      inputRate: 4,
      output: 0.015,
      cacheRead: 0.0001,
      cacheWrite: 0.0025,
    },
    {
      id: "gpt-6-sol",
      promptTokens: 272_000,
      inputRate: 2,
      output: 0.01,
      cacheRead: 0.0001,
      cacheWrite: 0.00125,
    },
    {
      id: "gpt-6-sol",
      promptTokens: 272_001,
      inputRate: 4,
      output: 0.015,
      cacheRead: 0.0002,
      cacheWrite: 0.0025,
    },
    {
      id: "gpt-6-luna",
      promptTokens: 272_000,
      inputRate: 0.1,
      output: 0.0005,
      cacheRead: 0.000005,
      cacheWrite: 0.0000625,
    },
    {
      id: "gpt-6-luna",
      promptTokens: 272_001,
      inputRate: 0.2,
      output: 0.00075,
      cacheRead: 0.00001,
      cacheWrite: 0.000125,
    },
  ])(
    "prices $id's full request at $promptTokens input tokens",
    ({ id, promptTokens, inputRate, ...expected }) => {
      const model = buildOpenAIProvider().resolveDynamicModel?.({
        provider: "openai",
        modelId: id,
        modelRegistry: modelRegistry(),
      });
      if (!model) {
        throw new Error(`${id} must resolve before pricing`);
      }
      const usage = {
        input: promptTokens - 1_000,
        output: 1_000,
        cacheRead: 500,
        cacheWrite: 500,
        totalTokens: promptTokens + 1_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      const cost = calculateCost(model, usage);
      expect(cost).toMatchObject(expected);
      expect(cost.input).toBeCloseTo((usage.input * inputRate) / 1_000_000);
    },
  );

  it.each(
    (["openai-responses", "openai-chatgpt-responses"] as const).flatMap((api) => [
      {
        api,
        id: "gpt-6-astra",
        off: null,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
      },
      {
        api,
        id: "gpt-6.1-sol",
        off: null,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      },
      {
        api,
        id: "gpt-6-sol",
        off: "none",
        efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      },
      {
        api,
        id: "gpt-6-luna",
        off: "none",
        efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      },
    ]),
  )("resolves $id with its own capabilities over $api", ({ api, id, off, efforts, cost }) => {
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: id,
      providerConfig: {
        api,
        baseUrl:
          api === "openai-responses"
            ? "https://api.openai.com/v1"
            : "https://chatgpt.com/backend-api/codex",
        models: [],
      },
      modelRegistry: modelRegistry(),
    });

    expect(model).toMatchObject({
      id,
      provider: "openai",
      api,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_050_000,
      contextTokens: api === "openai-chatgpt-responses" && id === "gpt-6.1-sol" ? 500_000 : 272_000,
      maxTokens: 128_000,
      cost,
      thinkingLevelMap: { off, minimal: "low", xhigh: "xhigh", max: "max" },
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: efforts,
        supportsTemperature: false,
        codeMode: "preferred",
      },
    });
  });

  it.each([
    { name: "no catalog", compat: undefined },
    {
      name: "reasoning disabled",
      modelId: "gpt-6.3-astra",
      compat: { supportsReasoningEffort: false },
    },
    {
      name: "a resolved thinking profile",
      modelId: "gpt-6.3-astra",
      compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low"] },
    },
    { name: "an explicit cache policy", compat: { cachesInstructions: true } },
    { name: "explicit system role", compat: { supportsDeveloperRole: false } },
    {
      name: "explicit opt-outs",
      compat: { cachesInstructions: true, codeMode: "capable" as const },
    },
    {
      name: "the legacy ChatGPT URL",
      compat: { supportsDeveloperRole: false },
      baseUrl: "https://chatgpt.com/backend-api",
    },
    {
      name: "a custom relay",
      compat: undefined,
      baseUrl: "https://relay.example/backend-api",
      relay: true,
    },
  ])("scopes ChatGPT defaults with $name", ({ compat, baseUrl, relay, modelId }) => {
    const id = modelId ?? "gpt-6.2-astra";
    const route = {
      api: "openai-chatgpt-responses",
      baseUrl: baseUrl ?? "https://chatgpt.com/backend-api/codex",
    } as const;
    const row = {
      ...route,
      provider: "openai",
      id,
      name: id,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_050_000,
      maxTokens: 512,
      maxTokensSource: "configured",
      compat,
    } satisfies ProviderRuntimeModel;
    const provider = buildOpenAIProvider();
    const model = provider.resolveDynamicModel?.({
      provider: "openai",
      modelId: id,
      agentRuntimeId: "openclaw",
      providerConfig: { ...route, models: [] },
      modelRegistry: modelRegistry([row]),
    });
    const providerUrl = relay
      ? "https://chatgpt.com/backend-api/codex"
      : "https://relay.example/backend-api";
    const normalize = (api: "openai-responses" | typeof route.api) => {
      const inherited = { ...row, api };
      return (
        provider.normalizeResolvedModel?.({
          provider: "openai",
          modelId: id,
          config: {
            models: {
              providers: {
                openai: {
                  api,
                  baseUrl: providerUrl,
                  models: [{ ...row, api: undefined }],
                },
              },
            },
          },
          model: inherited,
        }) ?? inherited
      );
    };
    for (const [result, expectedApi] of [
      [model, route.api],
      [normalize(route.api), route.api],
      [normalize("openai-responses"), relay ? "openai-responses" : route.api],
    ] as const) {
      expect(result).toMatchObject({
        api: expectedApi,
        baseUrl: relay ? route.baseUrl : "https://chatgpt.com/backend-api/codex",
        maxTokens: 512,
      });
      if (relay) {
        expect(result?.compat).toBeUndefined();
      } else {
        expect(result?.compat).toStrictEqual({
          cachesInstructions: false,
          ...(id === "gpt-6.2-astra" ? { codeMode: "preferred" } : {}),
          ...compat,
        });
      }
    }
  });

  it.each([128_000, 272_000, 700_000])(
    "preserves GPT-6.1 Sol subscription context override %s",
    (contextTokens) => {
      const exact: ProviderRuntimeModel = {
        id: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        provider: "openai",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        contextWindow: 1_050_000,
        contextTokens,
        maxTokens: 128_000,
      };
      const model = buildOpenAIProvider().resolveDynamicModel?.({
        provider: "openai",
        modelId: exact.id,
        providerConfig: {
          api: "openai-chatgpt-responses",
          baseUrl: exact.baseUrl,
          models: [],
        },
        modelRegistry: modelRegistry([exact]),
      });
      expect(model?.contextTokens).toBe(contextTokens);
    },
  );

  it.each(preferredModels)(
    "retains preferred capabilities for $id without discovery",
    ({ id, cost }) => {
      const model = buildOpenAIProvider().resolveDynamicModel?.({
        provider: "openai",
        modelId: id,
        agentRuntimeId: "openclaw",
        modelRegistry: modelRegistry(),
      });

      expect(model).toMatchObject({
        id,
        provider: "openai",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_050_000,
        contextTokens: 272_000,
        maxTokens: 128_000,
        cost,
        compat: { codeMode: "preferred" },
      });
      if (id.startsWith("gpt-5.6")) {
        expect(model?.thinkingLevelMap).toEqual({ off: "none", xhigh: "xhigh", max: "max" });
        expect(model?.compat).toMatchObject({
          supportsReasoningEffort: true,
          supportsTemperature: false,
          supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        });
      } else {
        expect(model?.mediaInput).toEqual({
          image: { maxSidePx: 6000, preferredSidePx: 2048, tokenMode: "detail" },
        });
      }
    },
  );

  it.each([
    {
      id: "gpt-6-astra",
      cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
      codeMode: "preferred",
    },
    {
      id: "gpt-6-sol",
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      codeMode: "capable",
    },
    {
      id: "gpt-6-luna",
      cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      codeMode: undefined,
    },
    {
      id: "gpt-5.6-sol",
      cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
      codeMode: "capable",
    },
  ] as const)("preserves exact registry metadata for $id", ({ id, cost, codeMode }) => {
    const provider = buildOpenAIProvider();
    const exactModel: ProviderRuntimeModel = {
      id,
      name: id,
      provider: "openai",
      api: "openai-completions",
      baseUrl: "https://proxy.example/v1",
      headers: { "X-Model-Route": "authored" },
      reasoning: true,
      input: ["text", "image"],
      cost,
      contextWindow: 1_050_000,
      contextTokens: 272_000,
      maxTokens: 128_000,
      compat: { supportedReasoningEfforts: ["registry-exact"], codeMode },
    };

    const model = provider.resolveDynamicModel?.({
      provider: "openai",
      modelId: id,
      modelRegistry: modelRegistry([exactModel]),
    });

    expect(model).toBe(exactModel);
  });

  it.each(["chat-latest", "gpt-5.4-mini"])(
    "does not promote unpreferred %s without discovery",
    (modelId) => {
      const model = buildOpenAIProvider().resolveDynamicModel?.({
        provider: "openai",
        modelId,
        modelRegistry: modelRegistry(),
      });
      expect(model?.id).toBe(modelId);
      expect(model?.compat?.codeMode).toBeUndefined();
    },
  );

  it("does not inherit a different model's Code Mode opt-out", () => {
    const template: ProviderRuntimeModel = {
      id: "gpt-5.4",
      name: "GPT-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_050_000,
      maxTokens: 128_000,
      cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
      compat: { codeMode: "capable" },
    };
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: "gpt-5.5",
      modelRegistry: modelRegistry([template]),
    });
    expect(model?.compat?.codeMode).toBe("preferred");
  });

  it.each(["openai-responses", "openai-chatgpt-responses"] as const)(
    "constructs %s models without adding the template's transport defaults",
    (api) => {
      const template: ProviderRuntimeModel = {
        id: "gpt-5.4",
        name: "Template",
        provider: "openai",
        api: "openai-completions",
        baseUrl: "https://template.example/v1",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 128_000,
        maxTokens: 8_192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        headers: { "X-Template": "preserved" },
        compat: { supportsDeveloperRole: true, codeMode: "capable" },
      };
      const original = structuredClone(template);
      const model = buildOpenAIProvider().resolveDynamicModel?.({
        provider: "openai",
        modelId: template.id,
        providerConfig: {
          api,
          baseUrl:
            api === "openai-responses"
              ? "https://api.openai.com/v1"
              : "https://chatgpt.com/backend-api/codex",
          models: [],
        },
        modelRegistry: modelRegistry([template]),
      });

      expect(model).not.toBe(template);
      expect(model).toMatchObject({ id: template.id, api, headers: original.headers });
      expect(model?.compat).toEqual(original.compat);
      expect(template).toEqual(original);
    },
  );

  it("retains the environment-selected endpoint with preferred metadata", () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://proxy.example/v1");
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: "gpt-5.6-luna",
      modelRegistry: modelRegistry(),
    });
    expect(model).toMatchObject({
      baseUrl: "https://proxy.example/v1",
      compat: { codeMode: "preferred" },
    });
  });

  it.each(["capable", undefined] as const)("preserves exact GPT-5.5 compat (%s)", (codeMode) => {
    const exact: ProviderRuntimeModel = {
      id: "gpt-5.5",
      name: "GPT-5.5",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_050_000,
      maxTokens: 128_000,
      cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
      compat: { supportsTemperature: true, codeMode },
    };
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: ` ${exact.id} `,
      modelRegistry: modelRegistry([exact]),
    });
    expect(model?.compat).toEqual(exact.compat);
  });

  it.each([
    ["gpt-4o", false],
    ["o3", true],
    ["ft:gpt-4.1-mini:acme::abc123", false],
  ] as const)("resolves the selected pre-GPT-5 ref %s with listing metadata", (id, reasoning) => {
    const model = buildOpenAIProvider().resolveDynamicModel?.({
      provider: "openai",
      modelId: id,
      modelRegistry: modelRegistry(),
    });
    expect(model).toEqual({
      id,
      name: id,
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      reasoning,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
    });
  });
});
