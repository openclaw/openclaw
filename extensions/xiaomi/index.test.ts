import { expectDefined } from "@openclaw/normalization-core";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it, vi } from "vitest";
import { makeTextToolResult } from "../test-support/message-fixtures.test-support.js";
import { runSingleProviderCatalog } from "../test-support/provider-model-test-helpers.js";
import xiaomiPlugin from "./index.js";

type OpenAICompletionsModel = Model<"openai-completions">;

const readTool = {
  name: "read",
  description: "Read data",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
};

const registerXiaomiPlugin = () =>
  registerProviderPlugin({
    plugin: xiaomiPlugin,
    id: "xiaomi",
    name: "Xiaomi Provider",
  });

async function getXiaomiProvider(id = "xiaomi") {
  const { providers } = await registerXiaomiPlugin();
  return requireRegisteredProvider(providers, id);
}

function mimoReasoningModel(
  id: "mimo-v2.5" | "mimo-v2.5-pro",
  provider: "xiaomi" | "xiaomi-token-plan" = "xiaomi",
): OpenAICompletionsModel {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://api.xiaomimimo.com/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 32_000,
  } as OpenAICompletionsModel;
}

function readToolReplayContext(provider = "xiaomi", reasoning = true): Context {
  const assistantMessage = makeAgentAssistantMessage({
    api: "openai-completions",
    provider,
    model: provider === "openai" ? "gpt-5.5" : "mimo-v2.5-pro",
    content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
    stopReason: "toolUse",
    timestamp: 2,
  });
  if (reasoning) {
    assistantMessage.content.unshift({
      type: "thinking",
      thinking: "call reasoning",
      thinkingSignature: "reasoning_content",
    });
  }
  return {
    messages: [assistantMessage, makeTextToolResult("call_1", "read", "ok", false, 3)],
    tools: [readTool],
  } as Context;
}

it("builds the static Xiaomi model catalog with reasoning flags", async () => {
  const provider = await getXiaomiProvider();
  const catalogProvider = await runSingleProviderCatalog({ catalog: provider.staticCatalog });

  expect(catalogProvider).toMatchObject({
    api: "openai-completions",
    baseUrl: "https://api.xiaomimimo.com/v1",
  });

  expect(catalogProvider.models?.find((model) => model.id === "mimo-v2.6-flash")).toMatchObject({
    input: ["text", "image"],
    reasoning: true,
    cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  });
});

it("exposes Token Plan catalog rows only after a provider config selects a region", async () => {
  const response = Response.json({
    data: [{ id: "mimo-v2.6-flash" }],
  });
  const release = vi.fn(async () => undefined);
  const guardedFetch = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
    response,
    finalUrl: "https://token-plan-cn.xiaomimimo.com/v1/models",
    release,
  });

  try {
    const provider = await getXiaomiProvider("xiaomi-token-plan");
    const runCatalog = (baseUrl?: string) =>
      provider.catalog?.run({
        config: baseUrl ? { models: { providers: { "xiaomi-token-plan": { baseUrl } } } } : {},
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "tp-test" }),
      } as never);
    expect(await runCatalog()).toBeNull();
    expect(guardedFetch).not.toHaveBeenCalled();
    const configured = await runCatalog("https://token-plan-cn.xiaomimimo.com/v1");
    if (!configured || !("provider" in configured)) {
      throw new Error("expected configured Xiaomi Token Plan catalog");
    }
    expect(configured.provider).toMatchObject({
      baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
      api: "openai-completions",
    });
    expect(configured.provider.models).toMatchObject([
      {
        id: "mimo-v2.6-flash",
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    const request = guardedFetch.mock.calls[0]?.[0];
    expect(request?.url).toBe("https://token-plan-cn.xiaomimimo.com/v1/models");
    expect(new Headers(request?.init?.headers).get("authorization")).toBe("Bearer tp-test");
    expect(response.bodyUsed).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    guardedFetch.mockRestore();
  }
});

it.each`
  choice                     | option                     | key          | error
  ${"xiaomi-api-key"}        | ${"xiaomiApiKey"}          | ${"tp-test"} | ${"This looks like a Xiaomi MiMo Token Plan key (tp-...). Re-run onboarding with one of: --auth-choice xiaomi-token-plan-cn, --auth-choice xiaomi-token-plan-sgp, or --auth-choice xiaomi-token-plan-ams."}
  ${"xiaomi-token-plan-ams"} | ${"xiaomiTokenPlanApiKey"} | ${"sk-test"} | ${"This looks like a Xiaomi MiMo pay-as-you-go key (sk-...). Re-run onboarding with --auth-choice xiaomi-api-key or pass --xiaomi-api-key."}
  ${"xiaomi-api-key"}        | ${"xiaomiApiKey"}          | ${"bad-key"} | ${'Xiaomi MiMo pay-as-you-go keys must start with "sk-". The entered key does not match the expected format.'}
  ${"xiaomi-token-plan-sgp"} | ${"xiaomiTokenPlanApiKey"} | ${"bad-key"} | ${'Xiaomi MiMo Token Plan keys must start with "tp-". The entered key does not match the expected format.'}
`("rejects keys for $choice ($option, $key)", async ({ choice, option, key, error }) => {
  const { providers } = await registerXiaomiPlugin();
  const resolved = resolveProviderPluginChoice({ providers, choice });
  const run = expectDefined(resolved?.method.runNonInteractive, "Xiaomi non-interactive auth");
  await expect(
    run({
      authChoice: choice,
      config: {},
      baseConfig: {},
      opts: { [option]: key },
      runtime: {} as never,
      resolveApiKey: async () => ({ key, source: "flag" }),
      toApiKeyCredential: vi.fn(),
    } as never),
  ).rejects.toThrow(error);
});

it("marks resolved MiMo models for empty array items omission", async () => {
  const provider = await getXiaomiProvider();
  const model = mimoReasoningModel("mimo-v2.5");

  expect(
    provider.normalizeResolvedModel?.({
      provider: "xiaomi",
      modelId: model.id,
      modelApi: model.api,
      model,
    } as never),
  ).toMatchObject({ compat: { omitEmptyArrayItems: true } });
});

it("only supplies missing upper aliases on eligible MiMo chat models", async () => {
  const plugin = await getXiaomiProvider();
  const base = mimoReasoningModel("mimo-v2.5");
  const normalize = (model: ProviderRuntimeModel) =>
    plugin.normalizeResolvedModel?.({
      model,
      provider: model.provider,
      modelId: model.id,
    })?.thinkingLevelMap;
  expect(normalize(base)).toEqual({ max: "max", xhigh: "max" });
  expect(base.thinkingLevelMap).toBeUndefined();
  expect(normalize({ ...base, compat: { thinkingLevels: ["off", "high", "max"] } })).toEqual({
    max: "max",
  });
  expect(normalize({ ...base, compat: { reasoningEffortMap: { max: "high" } } })).toEqual({
    xhigh: "max",
  });
  expect(normalize({ ...base, compat: { reasoningEffortMap: { xhigh: "high" } } })).toEqual({
    max: "max",
  });
  expect(
    normalize({
      ...base,
      compat: { reasoningEffortMap: { max: "high" }, supportedReasoningEfforts: ["high", "max"] },
    }),
  ).toEqual({ xhigh: "max" });
  expect(normalize({ ...base, thinkingLevelMap: { max: null } })).toEqual({
    max: null,
    xhigh: "high",
  });
  expect(normalize({ ...base, thinkingLevelMap: { xhigh: null } })).toEqual({
    xhigh: null,
    max: "max",
  });
  for (const row of [
    { ...base, api: "openai-responses" },
    { ...base, reasoning: false },
    { ...base, id: "mimo-v2.6-pro-ultraspeed", provider: "xiaomi-token-plan" },
    { ...base, compat: { supportedReasoningEfforts: ["low"] } },
    { ...base, compat: { supportsReasoningEffort: false } },
    { ...base, compat: { thinkingLevels: ["off", "high"] } },
    { ...base, compat: { thinkingLevels: ["high", "max"], supportedReasoningEfforts: ["high"] } },
    { ...base, compat: { reasoningEffortMap: { max: "high", xhigh: "high" } } },
    {
      ...base,
      compat: { reasoningEffortMap: { max: "high" }, supportedReasoningEfforts: ["high"] },
    },
    { ...base, thinkingLevelMap: { high: null, max: null } },
    { ...base, thinkingLevelMap: { xhigh: "high", max: "high" } },
  ] satisfies ProviderRuntimeModel[]) {
    expect(normalize(row)).toEqual(row.thinkingLevelMap);
  }
});

it("advertises thinking profiles for MiMo reasoning models only", async () => {
  const provider = await getXiaomiProvider();
  const resolveProfile = (modelId: string) =>
    provider.resolveThinkingProfile?.({ provider: "xiaomi", modelId } as never);
  expect(resolveProfile("mimo-v2.6-flash")).toMatchObject({
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
    defaultLevel: "high",
  });
  expect(resolveProfile("custom-model")).toBeUndefined();
});

it.each([
  ["xiaomi", "mimo-v2.5"],
  ["xiaomi", "mimo-v2.5-pro"],
  ["xiaomi", "mimo-v2.6-pro"],
  ["xiaomi", "mimo-v2.6-pro-ultraspeed"],
  ["xiaomi", "mimo-v2.6-flash"],
  ["xiaomi-token-plan", "mimo-v2.5"],
  ["xiaomi-token-plan", "mimo-v2.5-pro"],
  ["xiaomi-token-plan", "mimo-v2.6-pro"],
  ["xiaomi-token-plan", "mimo-v2.6-flash"],
])("accepts profile intent only for the exact %s/%s route", async (provider, modelId) => {
  const owner = await getXiaomiProvider(provider);
  const resolve = expectDefined(owner.resolveThinkingProfile, "MiMo thinking policy");
  const route = {
    provider,
    modelId,
    agentRuntime: "openclaw",
    api: "openai-completions",
  };
  const fallback = resolve(route);
  expect(fallback).toMatchObject({ defaultLevel: "high" });
  expect(fallback).not.toHaveProperty("requestedDefaultLevel");
  const request = { ...route, modelProfileDefaultThinkingLevel: "max" } as const;
  expect(resolve(request)).toStrictEqual({ ...fallback, requestedDefaultLevel: "max" });
  for (const change of [
    { provider: "mimo" },
    { modelId: "MIMO-V2.6-PRO" },
    { modelId: "MIMO-V2.6-FLASH" },
    { modelId: "MIMO-V2.6-PRO-ULTRASPEED" },
    { provider: "xiaomi-token-plan", modelId: "mimo-v2.6-pro-ultraspeed" },
    { modelId: "MIMO-V2.5-PRO" },
    { modelId: "MIMO-V2.5" },
    { agentRuntime: "fixture-native" },
    { agentRuntime: undefined },
    { api: "openai-responses" },
    { api: undefined },
    { thinkingLevelMap: { max: null } },
  ]) {
    expect(resolve({ ...request, ...change })).toStrictEqual(fallback);
  }
});

it("keeps explicit model and account restrictions when translating MiMo aliases", async () => {
  const plugin = await getXiaomiProvider();
  const model = mimoReasoningModel("mimo-v2.5");
  const route = { provider: model.provider, modelId: model.id };
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  for (const compat of [
    {},
    { supportsReasoningEffort: false },
    { supportedReasoningEfforts: ["low"] },
    { supportedReasoningEfforts: ["high"] },
    { supportedReasoningEfforts: ["max"] },
  ]) {
    for (const thinkingLevelMap of [{}, { high: null }, { max: null }, { high: null, max: null }]) {
      const selected = { ...model, compat, thinkingLevelMap };
      const payload: Record<string, unknown> = {};
      const stream = expectDefined(
        plugin.wrapStreamFn?.({
          ...route,
          model: selected,
          thinkingLevel: "max",
          streamFn: (current, _context, options) => {
            options?.onPayload?.(payload, current);
            const response = createAssistantMessageEventStream();
            response.end();
            return response;
          },
        }),
        "MiMo stream",
      );
      for (const reasoning of levels) {
        payload.reasoning_effort = "stale";
        await stream(
          selected,
          { messages: [] },
          {
            reasoning,
            onPayload: () => {
              payload.reasoning_effort = "stale";
            },
          },
        );
        expect(payload.thinking).toEqual({ type: reasoning === "off" ? "disabled" : "enabled" });
        const sent = payload.reasoning_effort;
        if (
          compat.supportsReasoningEffort !== false &&
          !compat.supportedReasoningEfforts &&
          Object.keys(thinkingLevelMap).length === 0
        ) {
          expect(sent).toBe(
            reasoning === "off"
              ? undefined
              : reasoning === "xhigh" || reasoning === "max"
                ? "max"
                : "high",
          );
        }
        if (sent !== undefined) {
          expect(reasoning).not.toBe("off");
          expect(compat.supportsReasoningEffort).not.toBe(false);
          expect(Object.keys(thinkingLevelMap)).not.toContain(sent);
          expect(compat.supportedReasoningEfforts ?? ["high", "max"]).toContain(sent);
          if (sent === "max") {
            expect(["max", "xhigh"]).toContain(reasoning);
          }
        }
      }
    }
  }
});

it("uses a configured MiMo upper alias without overriding an account exclusion", async () => {
  const plugin = await getXiaomiProvider();
  const base = mimoReasoningModel("mimo-v2.5");
  const payload: Record<string, unknown> = {};
  const wrap = expectDefined(plugin.wrapStreamFn, "MiMo wrapper");
  const stream = expectDefined(
    wrap({
      provider: base.provider,
      modelId: base.id,
      thinkingLevel: "max",
      streamFn: (model, _context, options) => {
        options?.onPayload?.(payload, model);
        const response = createAssistantMessageEventStream();
        response.end();
        return response;
      },
    }),
    "MiMo stream",
  );
  for (const patch of [
    { thinkingLevelMap: { max: "high" } },
    { compat: { reasoningEffortMap: { max: "high" } } },
  ]) {
    const model = { ...base, ...patch };
    await stream(model, { messages: [] });
    expect(payload.reasoning_effort).toBe("high");
    await stream(
      { ...model, compat: { ...model.compat, supportedReasoningEfforts: ["max"] } },
      { messages: [] },
    );
    expect(payload).not.toHaveProperty("reasoning_effort");
  }
  const disabled = { ...base, compat: { reasoningEffortMap: { max: " NONE " } } };
  await stream(
    disabled,
    { messages: [] },
    {
      onPayload: () => {
        payload.thinking = { type: "enabled" };
      },
    },
  );
  expect(payload.thinking).toEqual({ type: "disabled" });
  expect(payload).not.toHaveProperty("reasoning_effort");
  await stream(
    { ...disabled, compat: { ...disabled.compat, supportedReasoningEfforts: ["high"] } },
    { messages: [] },
    { reasoning: "high" },
  );
  expect(payload.thinking).toEqual({ type: "disabled" });
  expect(payload).not.toHaveProperty("reasoning_effort");
});

it("disables the selected MiMo alias inside the configured chat template", async () => {
  const plugin = await getXiaomiProvider();
  const model = {
    ...mimoReasoningModel("mimo-v2.5"),
    compat: {
      thinkingFormat: "qwen-chat-template" as const,
      supportedReasoningEfforts: ["high"],
      reasoningEffortMap: { max: "none" },
    },
  };
  const stream = expectDefined(
    plugin.wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      thinkingLevel: "max",
      streamFn: async (wire, context, options) => {
        const body = buildOpenAICompletionsParams(wire, context, options);
        const replacement = await options?.onPayload?.(body, wire);
        expect(body).toMatchObject({
          thinking: { type: "disabled" },
          chat_template_kwargs: { enable_thinking: false },
        });
        expect(body).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
        expect(replacement).toMatchObject({
          thinking: { type: "disabled" },
          chat_template_kwargs: { enable_thinking: false, preserve_thinking: false },
        });
        expect(replacement).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
        return createAssistantMessageEventStream();
      },
    }),
    "MiMo proxy",
  );
  await stream(
    model,
    { messages: [] },
    {
      reasoning: "high",
      onPayload: () => ({
        chat_template_kwargs: {
          enable_thinking: true,
          preserve_thinking: false,
          reasoning_effort: "high",
        },
      }),
    },
  );
});

it.each(["edit", "replace"])(
  "keeps MiMo response options on a disabled request after %s",
  async (mode) => {
    const plugin = await getXiaomiProvider();
    const model = mimoReasoningModel("mimo-v2.5");
    const reasoning = Object.freeze({ exclude: true, effort: "high", max_tokens: 1024 });
    const stream = expectDefined(
      plugin.wrapStreamFn?.({
        provider: model.provider,
        modelId: model.id,
        thinkingLevel: "off",
        extraParams: { extra_body: { reasoning } },
        streamFn: async (wire, context, options) => {
          const payload = buildOpenAICompletionsParams(wire, context, options);
          const sent = (await options?.onPayload?.(payload, wire)) ?? payload;
          expect(sent).toHaveProperty("thinking.type", "disabled");
          expect(sent).toHaveProperty("reasoning", { exclude: true });
          expect(sent).not.toHaveProperty("reasoning_effort");
          return createAssistantMessageEventStream();
        },
      }),
      "MiMo proxy",
    );
    await stream(
      model,
      { messages: [] },
      {
        reasoning: "off",
        onPayload: (body) => {
          if (mode === "replace") {
            return { reasoning };
          }
          Object.assign(body as object, { reasoning });
          return undefined;
        },
      },
    );
  },
);

it("keeps the proxy's binary off switch after a payload edit", async () => {
  const plugin = await getXiaomiProvider();
  const model = { ...mimoReasoningModel("mimo-v2.5"), compat: { thinkingFormat: "qwen" as const } };
  let sent: unknown;
  const stream = expectDefined(
    plugin.wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      thinkingLevel: "off",
      streamFn: async (wire, context, options) => {
        const payload = buildOpenAICompletionsParams(wire, context, options);
        sent = (await options?.onPayload?.(payload, wire)) ?? payload;
        return createAssistantMessageEventStream();
      },
    }),
    "proxy stream",
  );
  await stream(
    model,
    { messages: [] },
    {
      reasoning: "off",
      onPayload: (body) => {
        expect(body).toMatchObject({ enable_thinking: false, thinking: { type: "disabled" } });
        return { enable_thinking: true, reasoning_effort: "high" };
      },
    },
  );
  expect(sent).toEqual({ enable_thinking: false, thinking: { type: "disabled" } });
});

it.each(["together", "openrouter"] as const)(
  "keeps the configured MiMo switch in %s requests",
  async (thinkingFormat) => {
    const plugin = await getXiaomiProvider();
    const model = {
      ...mimoReasoningModel("mimo-v2.5"),
      compat: { thinkingFormat, supportedReasoningEfforts: [] },
    };
    for (const enabled of [false, true]) {
      const reasoning = Object.freeze({ enabled, exclude: true });
      const stream = expectDefined(
        plugin.wrapStreamFn?.({
          provider: model.provider,
          modelId: model.id,
          thinkingLevel: "off",
          extraParams: { extra_body: { reasoning } },
          streamFn: async (wire, context, options) => {
            const payload = buildOpenAICompletionsParams(wire, context, options);
            const sent = (await options?.onPayload?.(payload, wire)) ?? payload;
            expect(sent).toHaveProperty("reasoning", reasoning);
            expect(sent).toHaveProperty("thinking.type", enabled ? "enabled" : "disabled");
            expect(sent).not.toHaveProperty("reasoning_effort");
            return createAssistantMessageEventStream();
          },
        }),
        "MiMo proxy",
      );
      await stream(
        model,
        { messages: [] },
        {
          reasoning: "off",
          onPayload: (body) => {
            Object.assign(body as object, { reasoning });
          },
        },
      );
      await stream(
        model,
        { messages: [] },
        {
          reasoning: "off",
          onPayload: () => ({ reasoning: { enabled: !enabled } }),
        },
      );
    }
  },
);

it.each(["enabled", "disabled"])(
  "uses the configured %s switch for MiMo replay on an off turn",
  async (type) => {
    const plugin = await getXiaomiProvider();
    const model = mimoReasoningModel("mimo-v2.5");
    const messages = Object.freeze([
      Object.freeze({ role: "assistant", reasoning_content: "keep" }),
    ]);
    const body = { thinking: { type }, messages };
    let sent: unknown;
    const stream = expectDefined(
      plugin.wrapStreamFn?.({
        provider: model.provider,
        modelId: model.id,
        thinkingLevel: "off",
        extraParams: { extraBody: body },
        streamFn: async (wire, context, options) => {
          const payload = buildOpenAICompletionsParams(wire, context, options);
          sent = (await options?.onPayload?.(payload, wire)) ?? payload;
          return createAssistantMessageEventStream();
        },
      }),
      "MiMo replay",
    );
    await stream(
      model,
      { messages: [] },
      {
        reasoning: "off",
        onPayload: (payload) => {
          Object.assign(payload as object, body);
        },
      },
    );
    expect(sent).toHaveProperty("thinking.type", type);
    expect(sent).not.toHaveProperty("reasoning_effort");
    if (type === "enabled") {
      expect(sent).toHaveProperty("messages.0.reasoning_content", "keep");
    } else {
      expect(sent).not.toHaveProperty("messages.0.reasoning_content");
    }
    expect(messages).toEqual([{ role: "assistant", reasoning_content: "keep" }]);
  },
);

it.each(["foreign", "enabled", "disabled"] as const)(
  "handles %s reasoning replay",
  async (mode) => {
    const provider = mode === "enabled" ? "xiaomi-token-plan" : "xiaomi";
    const model = mimoReasoningModel(mode === "disabled" ? "mimo-v2.5" : "mimo-v2.5-pro", provider);
    const capture: { payload?: Record<string, unknown> } = {};
    const streamFn: StreamFn = (_model, context, options) => {
      capture.payload = buildOpenAICompletionsParams(model, context, { reasoning: "high" });
      options?.onPayload?.(capture.payload, model);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => stream.end());
      return stream;
    };
    const plugin = await getXiaomiProvider(provider);
    const stream = expectDefined(
      plugin.wrapStreamFn?.({
        provider,
        modelId: model.id,
        model,
        streamFn,
        thinkingLevel: mode === "disabled" ? "off" : "high",
      }),
      "Registered MiMo thinking stream",
    );
    await stream(
      model,
      readToolReplayContext(mode === "foreign" ? "openai" : provider, mode !== "foreign"),
      {},
    );
    const payload = capture.payload;
    const assistantMessage = (payload?.messages as Array<Record<string, unknown>> | undefined)?.[0];
    if (mode === "disabled") {
      expect(payload).toHaveProperty("thinking.type", "disabled");
      expect(assistantMessage).not.toHaveProperty("reasoning_content");
      return;
    }
    if (mode === "enabled") {
      expect(payload).toHaveProperty("thinking.type", "enabled");
    }
    expect(assistantMessage).toMatchObject({
      role: "assistant",
      reasoning_content: mode === "foreign" ? "" : "call reasoning",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
  },
);
