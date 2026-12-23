import { streamSimpleAnthropic } from "@openclaw/ai/internal/anthropic";
import { streamSimpleOpenAICompletions } from "@openclaw/ai/internal/openai";
import { clampThinkingLevel, type Context, type Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createZeroUsageFixture } from "openclaw/plugin-sdk/test-fixtures";
import { assert, describe, expect, it } from "vitest";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

describe("kimi provider plugin", () => {
  it("normalizes legacy Kimi Code ids to the stable API model id", async () => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(
      provider.normalizeResolvedModel?.({
        provider: "kimi",
        modelId: "kimi-code",
        model: {
          id: "kimi-code",
          name: "Kimi Code",
          provider: "kimi",
          api: "anthropic-messages",
        },
      } as never),
    ).toEqual({
      id: "kimi-for-coding",
      name: "Kimi Code",
      provider: "kimi",
      api: "anthropic-messages",
      thinkingLevelMap: {
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
    });

    expect(provider.normalizeModelId?.({ provider: "kimi", modelId: "k3[1m]" } as never)).toBe(
      "k3",
    );
  });

  it.each(["kimi-for-coding-highspeed"])(
    "keeps %s thinking enabled and repairs replay signatures",
    async (modelId) => {
      const provider = await registerSingleProviderPlugin(plugin);

      expect(provider.buildReplayPolicy?.({ provider: "kimi" })).toEqual({
        preserveSignatures: false,
      });
      expect(
        provider.resolveThinkingProfile?.({
          provider: "kimi",
          modelId,
          reasoning: true,
        } as never),
      ).toEqual({
        levels: [{ id: "low", label: "on" }],
        defaultLevel: "low",
      });
    },
  );

  it.each(["kimi-for-coding-highspeed"])(
    "keeps %s on when a profile request is inapplicable",
    async (modelId) => {
      const owner = await registerSingleProviderPlugin(plugin);
      const resolve = owner.resolveThinkingProfile;
      assert(resolve);
      const request = {
        provider: "kimi",
        modelId,
        api: "anthropic-messages",
        agentRuntime: "openclaw",
        modelProfileId: "openclaw/kimi-coding",
        modelProfileDefaultThinkingLevel: "low",
      } as const;
      const native = { levels: [{ id: "low", label: "on" }], defaultLevel: "low" };
      expect(resolve(request)).toStrictEqual({ ...native, requestedDefaultLevel: "low" });
      for (const patch of [
        { modelId: modelId.toUpperCase() },
        { provider: "moonshot" },
        { agentRuntime: "other" },
        { api: "openai-responses" },
        { modelProfileId: "openclaw/base" },
        { modelProfileDefaultThinkingLevel: "high" },
        { thinkingLevelMap: { low: null } },
      ] as const) {
        expect(resolve({ ...request, ...patch })).toStrictEqual(native);
      }
    },
  );

  it.each(["kimi-for-coding-highspeed"])(
    "sends enabled thinking for default, stored off, and on requests to %s",
    async (modelId) => {
      const provider = await registerSingleProviderPlugin(plugin);
      const model: Model<"anthropic-messages"> = {
        provider: "kimi",
        id: modelId,
        name: "Kimi Code",
        api: "anthropic-messages",
        baseUrl: "https://api.kimi.com/coding/",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 262144,
        maxTokens: 32768,
      };
      for (const thinkingLevel of [undefined, "off", "low"] as const) {
        const wrapped = provider.wrapStreamFn?.({
          provider: "kimi",
          modelId,
          model,
          thinkingLevel,
          streamFn: (runtimeModel, context, options) =>
            streamSimpleAnthropic({ ...runtimeModel, api: "anthropic-messages" }, context, options),
        });
        if (!wrapped) {
          throw new Error("Missing Kimi stream wrapper");
        }
        let payload: unknown;
        const stream = await wrapped(
          model,
          {
            messages: [
              { role: "user", content: "Answer with just the number: 3 + 7", timestamp: 0 },
            ],
          },
          {
            apiKey: "synthetic-kimi-key",
            onPayload: (value) => {
              payload = value;
              throw new Error("stop before network");
            },
          },
        );
        expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
        expect(payload).toMatchObject({ thinking: { type: "enabled", budget_tokens: 1024 } });
        expect(payload).not.toHaveProperty("output_config.effort");
      }
    },
  );

  it.each([
    ["weekly limit", "You've reached your weekly usage limit.", "rate_limit"],
    ["weekly window", "You've reached your weekly (7-day) usage limit.", "rate_limit"],
    ["seven-day limit", "Your seven-day usage limit has been reached.", "rate_limit"],
    ["7-day limit", "You've reached your 7-day usage limit.", "rate_limit"],
    [
      "agent access restriction",
      "Kimi For Coding is currently only available for Coding Agents such as Kimi CLI, Claude Code, Roo Code, Kilo Code, etc.",
      undefined,
    ],
  ] as const)("classifies the quota signal for %s", async (_name, errorMessage, expected) => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(
      provider.classifyFailoverReason?.({
        provider: "kimi",
        status: 403,
        errorType: "access_terminated_error",
        errorMessage,
      }),
    ).toBe(expected);
  });

  it.each([" KIMI ", "kimi-code", "kimi-coding"])(
    "declares and classifies quota exhaustion for provider %s",
    async (providerId) => {
      const provider = await registerSingleProviderPlugin(plugin);

      expect(manifest.providers).toContain(providerId.trim().toLowerCase());
      expect(
        provider.classifyFailoverReason?.({
          provider: providerId,
          status: 403,
          errorMessage: "Your quota will reset when the current window ends.",
        }),
      ).toBe("rate_limit");
    },
  );

  it.each([
    { providerId: "kimi", status: 401 },
    { providerId: "other-provider", status: 403 },
    { providerId: undefined, status: 403 },
  ])("preserves non-quota ownership for $providerId/$status", async ({ providerId, status }) => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(
      provider.classifyFailoverReason?.({
        provider: providerId,
        status,
        errorMessage: "Your quota will reset when the current window ends.",
      }),
    ).toBeUndefined();
  });

  it.each([
    { modelId: "k3", defaultLevel: "high" },
    { modelId: "k3[1m]", defaultLevel: "high" },
    { modelId: "K3-256K", defaultLevel: "high" },
    { modelId: "kimi-k3", defaultLevel: "off" },
    { modelId: " Kimi-K3 ", defaultLevel: "off" },
  ])(
    "exposes K3 thinking levels and the $defaultLevel default for $modelId",
    async ({ modelId, defaultLevel }) => {
      const provider = await registerSingleProviderPlugin(plugin);

      expect(
        provider.resolveThinkingProfile?.({
          provider: "kimi",
          modelId,
          reasoning: true,
        } as never),
      ).toEqual({
        levels: [
          { id: "off" },
          { id: "minimal" },
          { id: "low" },
          { id: "medium" },
          { id: "high" },
          { id: "adaptive" },
          { id: "xhigh" },
          { id: "max" },
        ],
        defaultLevel,
        preserveWhenCatalogReasoningFalse: true,
      });
    },
  );

  it.each(["k3.1-pro", "k3.1-pro-highspeed", "k3.2-flash", "kimi-for-coding", "kimi-code", "k2p5"])(
    "exposes K3 thinking levels without off for %s",
    async (modelId) => {
      const provider = await registerSingleProviderPlugin(plugin);

      expect(
        provider.resolveThinkingProfile?.({ provider: "kimi", modelId, reasoning: true } as never),
      ).toEqual({
        levels: ["minimal", "low", "medium", "high", "adaptive", "xhigh", "max"].map((id) => ({
          id,
        })),
        defaultLevel: "high",
        preserveWhenCatalogReasoningFalse: true,
      });
      expect(
        provider.normalizeResolvedModel?.({
          provider: "kimi",
          modelId,
          model: { id: modelId, provider: "kimi", api: "anthropic-messages" },
        } as never)?.thinkingLevelMap,
      ).toMatchObject({ xhigh: "max", max: "max" });
    },
  );

  it("keeps off available for Kimi models outside the Kimi Code K2 backend", async () => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(
      provider.resolveThinkingProfile?.({
        provider: "kimi",
        modelId: "kimi-k2-instruct",
        reasoning: true,
      } as never),
    ).toEqual({
      levels: [
        { id: "off", label: "off" },
        { id: "low", label: "on" },
      ],
      defaultLevel: "off",
    });
  });

  it("leaves K2 simple completions unchanged", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const streamFn = (() => undefined) as never;

    expect(
      provider.wrapSimpleCompletionStreamFn?.({
        provider: "kimi",
        modelId: "kimi-for-coding-highspeed",
        streamFn,
      } as never),
    ).toBe(streamFn);
  });

  it.each([
    { thinkingLevelMap: undefined, compat: undefined, selected: "max", effort: "max" },
    { thinkingLevelMap: { max: "low" }, compat: undefined, selected: "max", effort: "low" },
    { thinkingLevelMap: { max: null }, compat: undefined, selected: "xhigh", effort: "max" },
    {
      thinkingLevelMap: undefined,
      compat: { reasoningEffortMap: { max: "low", low: "high" } },
      selected: "max",
      effort: "low",
    },
  ] as const)(
    "keeps K3 model capabilities through selection and OpenAI serialization: $effort",
    async (row) => {
      const provider = await registerSingleProviderPlugin(plugin);
      const configured: Model<"openai-completions"> = {
        provider: "kimi",
        id: "Kimi-K3",
        name: "Kimi K3",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:19346/v1",
        reasoning: true,
        thinkingLevelMap: row.thinkingLevelMap,
        compat: row.compat,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 4096,
      };
      const model =
        provider.normalizeResolvedModel?.({
          provider: "kimi",
          modelId: configured.id,
          model: configured,
        }) ?? configured;
      const reasoning = clampThinkingLevel(model, "max");
      expect(reasoning).toBe(row.selected);
      const wrapped = provider.wrapStreamFn?.({
        provider: "kimi",
        modelId: model.id,
        model,
        thinkingLevel: "max",
        streamFn: (runtimeModel, context, options) =>
          streamSimpleOpenAICompletions(
            { ...runtimeModel, api: "openai-completions" },
            context,
            options,
          ),
      });
      if (!wrapped) {
        throw new Error("Missing Kimi stream wrapper");
      }
      let payload: unknown;
      const stream = await wrapped(
        model,
        { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
        {
          apiKey: "synthetic-kimi-key",
          reasoning,
          onPayload: (value) => {
            payload = value;
            throw new Error("stop before network");
          },
        },
      );
      expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
      expect(payload).toMatchObject({
        thinking: { type: "enabled" },
        reasoning_effort: row.effort,
      });
    },
  );

  it("preserves the configured Kimi endpoint and headers with a supplied K3 default", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    expect(provider.staticCatalog).toBeUndefined();
    const baseUrl = "https://kimi.example.test/coding/";
    const headers = { "User-Agent": "custom-kimi-client/1.0" };
    const catalog = await provider.catalog?.run({
      config: { models: { providers: { kimi: { baseUrl, headers, models: [] } } } },
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "synthetic-kimi-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      manifestModelDefaults: { models: [{ id: "k3", compat: { defaultThinkingLevel: "off" } }] },
    });
    assert(catalog && "provider" in catalog);
    expect(catalog.provider).toMatchObject({ baseUrl, headers, apiKey: "synthetic-kimi-key" });
    expect(catalog.provider.models.map(({ compat }) => compat?.defaultThinkingLevel)).toEqual([
      "off",
      "high",
      "high",
      "high",
      "high",
      "high",
      undefined,
    ]);
  });

  it.each([
    ["wrapStreamFn", "high"],
    ["wrapStreamFn", "low"],
    ["wrapSimpleCompletionStreamFn", "high"],
    ["wrapSimpleCompletionStreamFn", "low"],
  ] as const)("carries %s catalog thinking %s into the request", async (hook, expectedDefault) => {
    const providerId = "kimi";
    const provider = await registerSingleProviderPlugin(plugin);
    const modelId = provider.normalizeModelId?.({ provider: providerId, modelId: "k3[1m]" });
    expect(modelId).toBe("k3");
    const catalog = await provider.catalog?.run({
      config: {},
      env: {},
      providerIds: [providerId],
      resolveProviderApiKey: () => ({ apiKey: "synthetic-kimi-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      manifestModelDefaults:
        expectedDefault === "low"
          ? { models: [{ id: "k3", compat: { defaultThinkingLevel: "low" } }] }
          : undefined,
    });
    assert(catalog && "provider" in catalog);
    const row = catalog.provider.models.find((entry) => entry.id === modelId);
    assert(row);
    const defaultLevel = row.compat?.defaultThinkingLevel;
    assert(defaultLevel === expectedDefault);
    const model: Model = {
      provider: providerId,
      id: row.id,
      name: "Kimi K3",
      api: "anthropic-messages",
      baseUrl: catalog.provider.baseUrl,
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_048_576,
      maxTokens: 131_072,
    };
    const context: Context = {
      messages: [{ role: "user", content: "Reply with one word.", timestamp: 0 }],
    };
    let payload: unknown;
    const wrapped = provider[hook]?.({
      provider: providerId,
      modelId: model.id,
      model,
      ...(hook === "wrapSimpleCompletionStreamFn"
        ? { sourceApi: model.api }
        : { thinkingLevel: defaultLevel }),
      streamFn: (runtimeModel, streamContext, options) =>
        streamSimpleAnthropic(
          { ...runtimeModel, api: "anthropic-messages" },
          streamContext,
          options,
        ),
    });
    if (!wrapped) {
      throw new Error(`Kimi did not register ${hook}`);
    }
    const stream = await wrapped(model, context, {
      apiKey: "synthetic-kimi-key",
      ...(hook === "wrapSimpleCompletionStreamFn" ? { reasoning: defaultLevel } : {}),
      onPayload: (value) => {
        payload = value;
        throw new Error("stop before network");
      },
    });
    expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
    expect(payload).toMatchObject({
      model: "k3",
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: expectedDefault },
    });
    expect(payload).not.toHaveProperty("thinking.budget_tokens");
  });

  it.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "resolves per-call K3 thinking through one %s wrapper",
    async (hook) => {
      const provider = await registerSingleProviderPlugin(plugin);
      const model: Model = {
        provider: "kimi",
        id: "k3",
        name: "Kimi K3",
        api:
          hook === "wrapSimpleCompletionStreamFn"
            ? "openclaw-provider-simple:synthetic"
            : "anthropic-messages",
        baseUrl: "https://api.kimi.com/coding/",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 131_072,
      };
      const context: Context = {
        messages: [
          { role: "user", content: "First turn", timestamp: 0 },
          {
            role: "assistant",
            provider: "kimi",
            model: "k3",
            api: "anthropic-messages",
            content: [{ type: "thinking", thinking: "Retained thought", thinkingSignature: "" }],
            usage: createZeroUsageFixture(),
            stopReason: "stop",
            timestamp: 1,
          },
          { role: "user", content: "Next turn", timestamp: 2 },
        ],
      };
      let payload: unknown;
      const wrapped = provider[hook]?.({
        provider: "kimi",
        modelId: model.id,
        model,
        sourceApi: "anthropic-messages",
        thinkingLevel: "low",
        streamFn: (runtimeModel, streamContext, options) =>
          streamSimpleAnthropic(
            { ...runtimeModel, api: "anthropic-messages" },
            streamContext,
            options,
          ),
      });
      if (!wrapped) {
        throw new Error(`Kimi did not register ${hook}`);
      }
      for (const reasoning of ["off", "max", undefined, "high"] as const) {
        const stream = await wrapped(model, context, {
          apiKey: "synthetic-kimi-key",
          reasoning,
          onPayload: (value) => {
            payload = value;
            throw new Error("stop before network");
          },
        });
        expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
        expect(payload).toMatchObject({
          thinking:
            reasoning === "off"
              ? { type: "disabled" }
              : { type: "adaptive", display: "summarized" },
        });
        expect(payload).not.toHaveProperty("thinking.budget_tokens");
        if (reasoning === "off") {
          expect(payload).not.toHaveProperty("output_config.effort");
        } else {
          expect(payload).toMatchObject({
            output_config: { effort: reasoning ?? "low" },
            messages: expect.arrayContaining([
              expect.objectContaining({
                role: "assistant",
                content: expect.arrayContaining([
                  { type: "thinking", thinking: "Retained thought", signature: "" },
                ]),
              }),
            ]),
          });
        }
      }
    },
  );
});
