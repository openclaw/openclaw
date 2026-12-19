import assert from "node:assert/strict";
import {
  createBoundaryAwareStreamFnForModel,
  resolveWrappedOutputReservation,
} from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Context, Model, SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  testing as extraParamsTesting,
  type WrapProviderStreamFnParams,
} from "./embedded-agent-runner/extra-params.test-support.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { createZeroUsageFixture } from "./test-helpers/usage-fixtures.js";

vi.mock("../plugins/provider-hook-runtime.js", () => ({
  clearProviderRuntimePluginCacheForTest: vi.fn(),
  testing: {
    buildHookProviderCacheKey: () => "test-provider-hook-cache-key",
    clearProviderRuntimePluginCacheForTest: vi.fn(),
  },
  ensureProviderRuntimePluginHandle: vi.fn(),
  getModelProviderRuntimePluginHandle: () => undefined,
}));

function createAuthenticatedNativeSearchConfig(openaiCodex: {
  enabled: boolean;
  mode: "live" | "cached";
  allowedDomains?: string[];
}) {
  return {
    auth: {
      profiles: {
        "openai:default": { provider: "openai", mode: "oauth" },
      },
    },
    tools: { web: { search: { enabled: true, openaiCodex } } },
  };
}

function firstTransportHookCall(mock: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const call = mock.mock.calls[0]?.[0];
  if (!call || typeof call !== "object" || Array.isArray(call)) {
    throw new Error("expected provider transport hook call");
  }
  return call as Record<string, unknown>;
}

import { createOpenAIResponsesContextManagementWrapper } from "../llm/providers/stream-wrappers/openai.js";
import { createGoogleThinkingPayloadWrapper } from "../plugin-sdk/provider-stream-shared.js";
import {
  applyExtraParamsToAgent,
  resolveAgentTransportOverride,
  resolveExplicitSettingsTransport,
  resolvePreparedExtraParams,
} from "./embedded-agent-runner/extra-params.js";
import { log } from "./embedded-agent-runner/logger.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "./openai-completions-payload-policy.js";

function installFullProviderRuntimeDepsForTest() {
  extraParamsTesting.setProviderRuntimeDepsForTest({
    prepareProviderExtraParams: (params) => {
      if (params.provider !== "openai") {
        return undefined;
      }
      const transport = params.context.extraParams?.transport;
      if (transport === "auto" || transport === "sse" || transport === "websocket") {
        return params.context.extraParams;
      }
      return {
        ...params.context.extraParams,
        transport: "auto",
      };
    },
    resolveProviderExtraParamsForTransport: () => undefined,
    wrapProviderStreamFn: (params) => {
      if (
        params.provider === "openai" ||
        params.provider === "azure-openai" ||
        params.provider === "azure-openai-responses"
      ) {
        return buildProviderStreamFamilyHooks("openai-responses-defaults").wrapStreamFn?.(
          params.context,
        );
      }
      if (params.provider === "google") {
        return createGoogleThinkingPayloadWrapper(
          params.context.streamFn,
          params.context.thinkingLevel,
        );
      }
      return params.context.streamFn;
    },
  });
}

function withMinimalProviderRuntimeDepsForTest<T>(run: () => T): T {
  extraParamsTesting.setProviderRuntimeDepsForTest({
    prepareProviderExtraParams: () => undefined,
    resolveProviderExtraParamsForTransport: () => undefined,
    wrapProviderStreamFn: (params) => params.context.streamFn,
  });
  try {
    return run();
  } finally {
    installFullProviderRuntimeDepsForTest();
  }
}

beforeEach(() => {
  installFullProviderRuntimeDepsForTest();
});

afterEach(() => {
  extraParamsTesting.resetProviderRuntimeDepsForTest();
});

describe("applyExtraParamsToAgent", () => {
  function createOptionsCaptureAgent() {
    const calls: Array<SimpleStreamOptions | undefined> = [];
    const baseStreamFn: StreamFn = (_model, _context, options) => {
      calls.push(options);
      return {} as ReturnType<StreamFn>;
    };
    return {
      calls,
      agent: { streamFn: baseStreamFn },
    };
  }

  function buildModelConfig(modelKey: string, params: Record<string, unknown>) {
    return {
      agents: {
        defaults: {
          models: {
            [modelKey]: { params },
          },
        },
      },
    };
  }

  type OpenAIResponsesWrapperOptions = SimpleStreamOptions & {
    replayResponsesItemIds?: boolean;
  };
  type OpenAIResponsesWrapperCompat = NonNullable<Model<"openai-responses">["compat"]> & {
    supportsStore?: boolean;
  };

  const buildResponsesWrapperModel = (params: {
    provider: string;
    id: string;
    baseUrl: string;
    compat?: OpenAIResponsesWrapperCompat;
  }): Model<"openai-responses"> =>
    makeProviderModelFixture<"openai-responses">({
      api: "openai-responses",
      provider: params.provider,
      id: params.id,
      baseUrl: params.baseUrl,
      reasoning: true,
      contextWindow: 128_000,
      ...(params.compat ? { compat: params.compat } : {}),
    });

  const captureOpenAIResponsesWrapperReplay = (params: {
    model: Model<"openai-responses">;
    options?: OpenAIResponsesWrapperOptions;
  }): boolean | undefined => {
    let capturedOptions: OpenAIResponsesWrapperOptions | undefined;
    const baseStreamFn: StreamFn = (_model, _context, options) => {
      capturedOptions = options;
      return createAssistantMessageEventStream();
    };
    const streamFn = createOpenAIResponsesContextManagementWrapper(baseStreamFn);

    void streamFn(params.model, { messages: [] }, params.options);

    return capturedOptions?.replayResponsesItemIds;
  };

  it("passes the agent context to a replacement wrapper and drops the base reply guarantee", async () => {
    let capturedContext: WrapProviderStreamFnParams["context"] | undefined;
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: () => undefined,
      wrapProviderStreamFn: (params) => {
        capturedContext = params.context;
        return () => createAssistantMessageEventStream();
      },
    });

    const agent = { streamFn: (() => ({}) as ReturnType<StreamFn>) as StreamFn };
    const model = {
      api: "openai-chatgpt-responses",
      provider: "openai",
      id: "gpt-5.4",
    } as Model<"openai-chatgpt-responses">;

    const applied = applyExtraParamsToAgent(
      agent,
      undefined,
      "openai",
      "gpt-5.4",
      undefined,
      "high",
      "cass",
      "/tmp/openclaw-workspace",
      model,
      "/tmp/openclaw-agent",
      undefined,
      {
        resolveOutputTokens: () => 2_048,
        nativeWebSearchPolicyContext: {
          sessionKey: "agent:cass:main",
          sandboxToolPolicy: { deny: ["group:web"] },
          messageProvider: "teams",
          agentAccountId: "acct-1",
          groupId: "group-1",
          groupChannel: "General",
          groupSpace: "space-1",
          spawnedBy: "agent:cass:main",
          senderId: "alice",
          senderName: "Alice",
          senderUsername: "alice-user",
          senderE164: "+15551234567",
        },
      },
    );

    expect(await applied.resolveOutputTokens?.(model, {})).toBeUndefined();
    expect(capturedContext?.agentDir).toBe("/tmp/openclaw-agent");
    expect(capturedContext?.workspaceDir).toBe("/tmp/openclaw-workspace");
    expect(capturedContext?.nativeWebSearchAllowedByToolPolicy).toBe(false);
    expect("nativeWebSearchPolicyContext" in (capturedContext ?? {})).toBe(false);
  });

  it("withholds the fixed-cost exception when a prebuilt cache replaces the local prefix", () => {
    const { agent, calls } = createOptionsCaptureAgent();
    const model = makeProviderModelFixture<"google-generative-ai">({
      api: "google-generative-ai",
      provider: "google",
      id: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    const cachedContent = "cachedContents/remote-prefix";
    const applied = withMinimalProviderRuntimeDepsForTest(() =>
      applyExtraParamsToAgent(
        agent,
        undefined,
        model.provider,
        model.id,
        { cachedContent },
        undefined,
        undefined,
        undefined,
        model,
        undefined,
        undefined,
        { resolveOutputTokens: () => 1_200 },
      ),
    );
    void agent.streamFn(model, { messages: [] });
    expect(calls[0]).toMatchObject({ cachedContent });
    expect(applied.resolveOutputTokens).toBeUndefined();
  });

  function runResponsesPayloadMutationCase(params: {
    model:
      | Model<"openai-responses">
      | Model<"azure-openai-responses">
      | Model<"openai-chatgpt-responses">
      | Model<"openai-completions">
      | Model<"anthropic-messages">
      | Model<"google-generative-ai">;
    options?: SimpleStreamOptions;
    cfg?: Record<string, unknown>;
    extraParamsOverride?: Record<string, unknown>;
    payload?: Record<string, unknown>;
    thinkingLevel?: Parameters<typeof applyExtraParamsToAgent>[5];
  }) {
    const payload = params.payload ?? { store: false };
    let calls = 0;
    const baseStreamFn: StreamFn = (model, _context, options) => {
      calls += 1;
      options?.onPayload?.(payload, model);
      return {} as ReturnType<StreamFn>;
    };
    const agent = { streamFn: baseStreamFn };
    applyExtraParamsToAgent(
      agent,
      params.cfg as Parameters<typeof applyExtraParamsToAgent>[1],
      params.model.provider,
      params.model.id,
      params.extraParamsOverride,
      params.thinkingLevel,
    );
    const context: Context = { messages: [] };
    void agent.streamFn?.(params.model, context, params.options ?? {});
    expect(calls).toBe(1);
    return payload;
  }

  function runParallelToolCallsPayloadMutationCase(
    params: Parameters<typeof runResponsesPayloadMutationCase>[0],
  ) {
    return withMinimalProviderRuntimeDepsForTest(() =>
      runResponsesPayloadMutationCase({ ...params, payload: params.payload ?? {} }),
    );
  }

  it.each([
    ["DeepSeek V4", "deepseek-v4-pro"],
    ["MiMo V2.6", "xiaomi/mimo-v2.6-flash"],
  ])("fills %s reasoning_content for unowned OpenAI-compatible proxy models", (_name, id) => {
    const payload = runResponsesPayloadMutationCase({
      thinkingLevel: "high",
      model: { api: "openai-completions", provider: "opencode", id } as Model<"openai-completions">,
      payload: {
        messages: [
          { role: "user", content: "continue" },
          { role: "assistant", content: "I used a tool" },
          { role: "tool", content: "ok" },
        ],
      },
    });

    const messages = payload.messages as Array<Record<string, unknown>>;
    expect(payload.thinking).toEqual({ type: "enabled" });
    expect(payload.reasoning_effort).toBe("high");
    expect(messages[0]).not.toHaveProperty("reasoning_content");
    expect(messages[1]).toHaveProperty("reasoning_content", "");
    expect(messages[2]).not.toHaveProperty("reasoning_content");
  });

  it("does not add DeepSeek V4 thinking params on the Foundry fallback path", () => {
    const payload = runResponsesPayloadMutationCase({
      thinkingLevel: "high",
      model: {
        api: "openai-completions",
        provider: "microsoft-foundry",
        id: "deepseek-v4-pro",
      } as Model<"openai-completions">,
      payload: {
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hello" }],
      },
    });

    expect(payload.reasoning_effort).toBe("high");
    expect(payload).not.toHaveProperty("thinking");
  });

  it("promotes reasoning-only MiMo V2 proxy finals to visible text", async () => {
    const resultMessage = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "proxy final answer" }],
      api: "openai-completions",
      provider: "opencode",
      model: "xiaomi/mimo-v2-pro",
      usage: createZeroUsageFixture(),
      stopReason: "stop",
      timestamp: 1,
    } as const;
    const baseStreamFn: StreamFn = () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: resultMessage as never });
      });
      return stream;
    };
    const agent = { streamFn: baseStreamFn };
    applyExtraParamsToAgent(agent, undefined, "opencode", "xiaomi/mimo-v2-pro", undefined, "high");

    const model = {
      api: "openai-completions",
      provider: "opencode",
      id: "xiaomi/mimo-v2-pro",
    } as Model<"openai-completions">;
    const stream = await agent.streamFn?.(model, { messages: [] }, {});
    assert(stream, "expected stream function");
    const events: unknown[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        type: "done",
        reason: "stop",
        message: {
          ...resultMessage,
          content: [{ type: "text", text: "proxy final answer" }],
        },
      },
    ]);
    await expect(stream.result()).resolves.toMatchObject({
      content: [{ type: "text", text: "proxy final answer" }],
    });
  });

  it("strips disabled reasoning payloads for native OpenAI responses models that do not support none", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-responses",
        provider: "openai",
        id: "gpt-5",
        baseUrl: "https://api.openai.com/v1",
      } as Model<"openai-responses">,
      payload: {
        reasoning: { effort: "none", summary: "auto" },
      },
      thinkingLevel: "off",
    });

    expect(payload).toStrictEqual({
      parallel_tool_calls: true,
      store: true,
      text: { verbosity: "low" },
    });
  });

  it.each([
    {
      name: "uses canonical model config keys for provider-prefixed model ids",
      configKey: "openrouter/auto",
      params: { parallel_tool_calls: false },
      extraParamsOverride: undefined,
      model: {
        api: "openai-completions",
        provider: "openrouter",
        id: "openrouter/auto",
      } as Model<"openai-completions">,
      expected: false,
    },
    {
      name: "keeps legacy double-prefixed model config fallback for provider-prefixed model ids",
      configKey: "openrouter/openrouter/auto",
      params: { parallel_tool_calls: false },
      extraParamsOverride: undefined,
      model: {
        api: "openai-completions",
        provider: "openrouter",
        id: "openrouter/auto",
      } as Model<"openai-completions">,
      expected: false,
    },
    {
      name: "injects parallel_tool_calls for openai-responses payloads when configured",
      configKey: "openai/gpt-5",
      params: { parallelToolCalls: true },
      extraParamsOverride: undefined,
      model: {
        api: "openai-responses",
        provider: "openai",
        id: "gpt-5",
        baseUrl: "https://api.openai.com/v1",
      } as Model<"openai-responses">,
      expected: true,
    },
    {
      name: "lets runtime override win across alias styles for parallel_tool_calls",
      configKey: "nvidia-nim/moonshotai/kimi-k2.5",
      params: { parallel_tool_calls: true },
      extraParamsOverride: { parallelToolCalls: false },
      model: {
        api: "openai-completions",
        provider: "nvidia-nim",
        id: "moonshotai/kimi-k2.5",
      } as Model<"openai-completions">,
      expected: false,
    },
  ])("$name", ({ configKey, params, extraParamsOverride, model, expected }) => {
    const payload = runParallelToolCallsPayloadMutationCase({
      cfg: buildModelConfig(configKey, params),
      extraParamsOverride,
      model,
    });

    expect(payload.parallel_tool_calls).toBe(expected);
  });

  it("isolates request params for two declared sibling IDs", () => {
    const baseUrl = "https://lab.invalid/v1";
    const api = "openai-completions";
    const models = ["vision", "lab/vision"].map((id) =>
      makeProviderModelFixture<"openai-completions">({
        id,
        provider: "lab",
        api,
        baseUrl,
      }),
    );
    const cfg = {
      models: { providers: { lab: { api, baseUrl, models } } },
      agents: {
        defaults: {
          models: {
            "lab/vision": { params: { parallel_tool_calls: true } },
            "lab/lab/vision": { params: { parallel_tool_calls: false } },
          },
        },
      },
    };
    const read = (config: Parameters<typeof runParallelToolCallsPayloadMutationCase>[0]["cfg"]) =>
      models.map(
        (model) =>
          runParallelToolCallsPayloadMutationCase({ cfg: config, model }).parallel_tool_calls,
      );
    expect(read(cfg)).toEqual([true, false]);
    expect(
      read({
        ...cfg,
        agents: {
          defaults: { models: { "lab/vision": cfg.agents.defaults.models["lab/vision"] } },
        },
      }),
    ).toEqual([true, undefined]);
  });

  function createGoogleCompletionsModel(): Model<"openai-completions"> {
    return {
      api: "openai-completions",
      provider: "google",
      id: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    } as Model<"openai-completions">;
  }

  it("keeps store untouched for native openai-completions payloads", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-completions",
        provider: "openai",
        id: "gpt-4.1",
        baseUrl: "https://api.openai.com/v1",
      } as Model<"openai-completions">,
      payload: {
        messages: [],
        store: false,
      },
    });

    expect(payload.store).toBe(false);
  });

  it.each([
    ["max_tokens", 1200, 3000],
    ["max_completion_tokens", 3000, 1200],
  ] as const)("reserves the final extra_body.%s override", async (field, before, after) => {
    const model = {
      ...createGoogleCompletionsModel(),
      provider: "openai",
      id: "gpt-4.1",
      baseUrl: "https://api.openai.com/v1",
      maxTokens: before,
      compat: { maxTokensField: field },
    };
    const payload = { [field]: before };
    const wrapped = createOpenAICompletionsPayloadPolicyWrapper(
      (selected, _context, options) => {
        void options?.onPayload?.(payload, selected);
        return createAssistantMessageEventStream();
      },
      [{ extra_body: { [field]: after } }],
      resolveWrappedOutputReservation(
        createBoundaryAwareStreamFnForModel(model)?.resolveOutputTokens,
        (_model, _options, limit) => limit,
      ),
    );
    await wrapped(model, { messages: [] });
    expect(payload[field]).toBe(after);
    expect(await wrapped.resolveOutputTokens?.(model, {})).toBe(payload[field]);
    if (after < before) {
      const proxy = {
        ...model,
        provider: "fixture",
        baseUrl: "https://fixture.invalid/v1",
        contextWindow: 8_000,
      };
      expect(await wrapped.resolveOutputTokens?.(proxy, {})).toEqual({
        maxTokens: before,
        contextWindow: 7_999,
      });
    }
  });

  it("does not price replaced messages or trust a limit without a verified stream", async () => {
    const model = createGoogleCompletionsModel();
    const wrap = (extraBody: Record<string, unknown>, limit?: () => number) =>
      createOpenAICompletionsPayloadPolicyWrapper(
        () => createAssistantMessageEventStream(),
        [{ extraBody }],
        limit,
      ).resolveOutputTokens?.(model, {});
    const response_format = {
      type: "json_schema",
      json_schema: { name: "reply", schema: { type: "object" } },
    };
    const local = {
      ...model,
      provider: "ollama",
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindow: 32_000,
      maxTokens: 1_200,
    };
    const formatBudget = async (
      hasTools: boolean,
      extraBody?: Record<string, unknown>,
      selected: typeof model = local,
      format: Record<string, unknown> = response_format,
    ) => {
      const limit = await createOpenAICompletionsPayloadPolicyWrapper(
        () => createAssistantMessageEventStream(),
        [{ response_format: format, extraBody }],
        createBoundaryAwareStreamFnForModel(selected)?.resolveOutputTokens,
      ).resolveOutputTokens?.(selected, { hasTools, maxTokens: 1200 });
      return limit && typeof limit === "object" ? limit.maxTokens : limit;
    };
    expect(await formatBudget(true)).toBe(1_200);
    expect(await formatBudget(false)).toBeNull();
    expect(await formatBudget(true, { response_format })).toBeNull();
    const unsupported = { ...model, compat: { supportsJsonSchemaResponseFormat: false } };
    expect(
      await formatBudget(true, undefined, unsupported, response_format.json_schema.schema),
    ).toBe(1200);
    expect(await formatBudget(true, undefined, unsupported)).toBeNull();
    expect(await wrap({ messages: [] }, () => 1_200)).toBeNull();
    const options = { num_ctx: 28_000 };
    const resolveLimit = vi.fn(() => 1_200);
    expect(await wrap({ options }, resolveLimit)).toBe(1_200);
    expect(resolveLimit).toHaveBeenCalledWith(model, { extraBody: { options } });
    expect(await wrap({ max_tokens: 3_000 })).toBeNull();
    expect(await wrap({ max_completion_tokens: 128 }, () => 3_000)).toBe(3_000);
  });

  it.each([false, true, undefined])(
    "keeps configured tool fields consistent with supportsTools=%s",
    (supportsTools) => {
      const controls = {
        tools: [{ type: "function", function: { name: "read" } }],
        tool_choice: "required",
        tool_stream: true,
        functions: [{ name: "read" }],
        function_call: "auto",
      };
      const payload = runResponsesPayloadMutationCase({
        cfg: buildModelConfig("google/gemini-2.5-pro", {
          extraBody: { ...controls, temperature: 0.2 },
          parallelToolCalls: true,
        }),
        model: { ...createGoogleCompletionsModel(), compat: { supportsTools } },
        payload: { messages: [] },
      });
      expect(payload.temperature).toBe(0.2);
      if (supportsTools === false) {
        for (const key of [...Object.keys(controls), "parallel_tool_calls"]) {
          expect(payload).not.toHaveProperty(key);
        }
      } else {
        expect(payload).toMatchObject({ ...controls, parallel_tool_calls: true });
      }
    },
  );

  it.each([
    ["chat_template_kwargs", "chatTemplateKwargs", "extra_body", "extraBody"],
    ["chatTemplateKwargs", "chat_template_kwargs", "extraBody", "extra_body"],
  ] as const)(
    "uses the narrower setting when %s precedes %s",
    (outerTemplate, innerTemplate, outerBody, innerBody) => {
      const model = createGoogleCompletionsModel();
      const cfg = {
        agents: {
          defaults: {
            params: { [outerTemplate]: { enable_thinking: true }, [outerBody]: { temperature: 1 } },
            models: {
              [`${model.provider}/${model.id}`]: {
                params: {
                  [innerTemplate]: { enable_thinking: false },
                  [innerBody]: { temperature: 0 },
                },
              },
            },
          },
        },
      };
      const payload = runResponsesPayloadMutationCase({
        cfg,
        model,
        payload: { chat_template_kwargs: { preserve_thinking: true } },
      });
      expect(payload.chat_template_kwargs).toEqual({
        preserve_thinking: true,
        enable_thinking: false,
      });
      expect(payload.temperature).toBe(0);
    },
  );

  it("resolves request body aliases before provider preparation", () => {
    const model = createGoogleCompletionsModel();
    const prepared = resolvePreparedExtraParams({
      cfg: buildModelConfig(`${model.provider}/${model.id}`, {
        chat_template_kwargs: { enable_thinking: true },
        extra_body: { temperature: 1 },
      }),
      provider: model.provider,
      modelId: model.id,
      extraParamsOverride: {
        chatTemplateKwargs: { enable_thinking: false },
        extraBody: { temperature: 0 },
      },
    });
    expect(prepared.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(prepared.extra_body).toEqual({ temperature: 0 });
    expect(prepared).not.toHaveProperty("extraBody");
    expect(prepared).not.toHaveProperty("chatTemplateKwargs");
  });

  it("merges extra_body into openai-completions payloads before proxy store stripping", () => {
    const payload = runResponsesPayloadMutationCase({
      cfg: buildModelConfig("google/gemini-2.5-pro", {
        chat_template_kwargs: { enable_thinking: true, template_only: true },
        extraBody: {
          google: { thinking_config: { thinking_budget: 0 } },
          chat_template_kwargs: { enable_thinking: false },
          store: false,
        },
      }),
      model: createGoogleCompletionsModel(),
      payload: {
        messages: [],
      },
    });

    expect(payload.google).toEqual({ thinking_config: { thinking_budget: 0 } });
    expect(payload.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(payload).not.toHaveProperty("store");
  });

  it.each([
    {
      name: "absent tools",
      payload: {},
      extraBody: { tool_choice: "required" },
      expected: undefined,
    },
    {
      name: "empty tools",
      payload: { tools: [] },
      extraBody: { tool_choice: "required" },
      expected: undefined,
    },
    {
      name: "tools with the default choice",
      payload: { tools: [{ type: "function", function: { name: "read" } }], tool_choice: "auto" },
      extraBody: { tool_choice: "required" },
      expected: "required",
    },
    {
      name: "tools supplied by extra_body",
      payload: {},
      extraBody: {
        tools: [{ type: "function", function: { name: "read" } }],
        tool_choice: "required",
      },
      expected: "required",
    },
    {
      name: "a caller choice without an extra_body choice",
      payload: { tool_choice: "none" },
      extraBody: { temperature: 0 },
      expected: "none",
    },
  ])(
    "scopes extra_body tool_choice to the final tools: $name",
    ({ payload, extraBody, expected }) => {
      const result = runResponsesPayloadMutationCase({
        cfg: buildModelConfig("google/gemini-2.5-pro", { extra_body: extraBody }),
        model: createGoogleCompletionsModel(),
        payload,
      });

      if (expected === undefined) {
        expect(result).not.toHaveProperty("tool_choice");
      } else {
        expect(result.tool_choice).toBe(expected);
      }
    },
  );

  it.each<[string, unknown]>([["messages", [{ role: "user", content: "configured message" }]]])(
    "warns when extra_body overrides framework-managed %s",
    (key, value) => {
      const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
      try {
        const payload = runResponsesPayloadMutationCase({
          extraParamsOverride: {
            extra_body: {
              [key]: value,
            },
          },
          model: {
            api: "openai-completions",
            provider: "deepseek",
            id: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
          } as Model<"openai-completions">,
          payload: {
            messages: [],
            model: "deepseek-chat",
            stream: true,
          },
        });

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`framework-managed request keys: ${key}`),
        );
        expect(payload[key]).toEqual(value);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      name: "warns and skips invalid chat_template_kwargs params",
      configKey: "vllm/nemotron-3-super",
      params: { chat_template_kwargs: "not-an-object" },
      model: {
        api: "openai-completions",
        provider: "vllm",
        id: "nemotron-3-super",
        baseUrl: "http://127.0.0.1:8000/v1",
      } as Model<"openai-completions">,
      payload: { messages: [] },
      missingProperty: "chat_template_kwargs",
      warning: "ignoring invalid chat_template_kwargs param: not-an-object",
    },
    {
      name: "warns and skips invalid extra_body params",
      configKey: "google/gemini-2.5-pro",
      params: { extra_body: "not-an-object" },
      model: createGoogleCompletionsModel(),
      payload: undefined,
      missingProperty: "extra_body",
      warning: "ignoring invalid extra_body param: not-an-object",
    },
  ])("$name", ({ configKey, params, model, payload: initialPayload, missingProperty, warning }) => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const payload = runResponsesPayloadMutationCase({
        cfg: buildModelConfig(configKey, params),
        model,
        payload: initialPayload,
      });

      expect(payload).not.toHaveProperty(missingProperty);
      expect(warnSpy).toHaveBeenCalledWith(warning);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([
    {
      name: "does not inject parallel_tool_calls for unsupported APIs",
      cfg: buildModelConfig("anthropic/claude-sonnet-4-6", {
        parallel_tool_calls: false,
      }),
      extraParamsOverride: undefined,
      model: {
        api: "anthropic-messages",
        provider: "anthropic",
        id: "claude-sonnet-4-6",
      } as Model<"anthropic-messages">,
    },
    {
      name: "lets null runtime override suppress inherited parallel_tool_calls injection",
      cfg: buildModelConfig("nvidia-nim/moonshotai/kimi-k2.5", {
        parallel_tool_calls: true,
      }),
      extraParamsOverride: { parallelToolCalls: null },
      model: {
        api: "openai-completions",
        provider: "nvidia-nim",
        id: "moonshotai/kimi-k2.5",
      } as Model<"openai-completions">,
    },
  ])("$name", ({ cfg, extraParamsOverride, model }) => {
    const payload = runParallelToolCallsPayloadMutationCase({
      cfg,
      extraParamsOverride,
      model,
    });

    expect(payload).not.toHaveProperty("parallel_tool_calls");
  });

  it("warns and skips invalid parallel_tool_calls values", () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const payload = runParallelToolCallsPayloadMutationCase({
        cfg: buildModelConfig("nvidia-nim/moonshotai/kimi-k2.5", {
          parallelToolCalls: "false",
        }),
        model: {
          api: "openai-completions",
          provider: "nvidia-nim",
          id: "moonshotai/kimi-k2.5",
        } as Model<"openai-completions">,
      });

      expect(payload).not.toHaveProperty("parallel_tool_calls");
      expect(warnSpy).toHaveBeenCalledWith("ignoring invalid parallel_tool_calls param: false");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("normalizes thinking=off to null for SiliconFlow Pro models", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-completions",
        provider: "siliconflow",
        id: "Pro/MiniMaxAI/MiniMax-M2.7",
      } as Model<"openai-completions">,
      payload: { thinking: "off" },
      thinkingLevel: "off",
    });
    expect(payload?.thinking).toBeNull();
  });

  it("sanitizes invalid Atproxy Gemini negative thinking budgets", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "google-generative-ai",
        provider: "atproxy",
        id: "gemini-3.1-pro-high",
      } as Model<"google-generative-ai">,
      payload: {
        contents: [
          {
            role: "user",
            parts: [
              { text: "describe image" },
              {
                inlineData: {
                  mimeType: "image/png",
                  data: "ZmFrZQ==",
                },
              },
            ],
          },
        ],
        config: {
          thinkingConfig: {
            includeThoughts: true,
            thinkingBudget: -1,
          },
        },
      },
      thinkingLevel: "high",
    });
    const thinkingConfig = (
      payload?.config as { thinkingConfig?: Record<string, unknown> } | undefined
    )?.thinkingConfig;
    expect(thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
    expect(
      (
        payload?.contents as
          | Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }>
          | undefined
      )?.[0]?.parts?.[1]?.inlineData,
    ).toEqual({
      mimeType: "image/png",
      data: "ZmFrZQ==",
    });
  });

  it.each([
    {
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      thinkingLevel: "xhigh",
      expected: "XHIGH",
    },
    {
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      thinkingLevel: undefined,
      expected: "XHIGH",
    },
    { thinkingLevelMap: { minimal: null }, thinkingLevel: "xhigh", expected: "HIGH" },
    { thinkingLevelMap: { minimal: null, xhigh: null }, thinkingLevel: "xhigh", expected: "HIGH" },
  ] as const)(
    "keeps Gemini thinkingLevelMap $thinkingLevelMap at $thinkingLevel as $expected",
    ({ thinkingLevelMap, thinkingLevel, expected }) => {
      const payload = runResponsesPayloadMutationCase({
        ...(thinkingLevel ? { thinkingLevel } : {}),
        model: {
          api: "google-generative-ai",
          provider: "google",
          id: "gemini-4-hydrogen",
          reasoning: true,
          thinkingLevelMap,
        } as Model<"google-generative-ai">,
        payload: {
          config: { thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } },
        },
      });
      expect(payload.config).toStrictEqual({
        thinkingConfig: { includeThoughts: true, thinkingLevel: expected },
      });
    },
  );

  it("preserves Gemma 4 thinking off instead of rewriting thinkingBudget=0 to MINIMAL", () => {
    const payload = runResponsesPayloadMutationCase({
      thinkingLevel: "off",
      model: {
        api: "google-generative-ai",
        provider: "google",
        id: "gemma-4-26b-a4b-it",
        reasoning: true,
      } as Model<"google-generative-ai">,
      payload: { config: { thinkingConfig: { thinkingBudget: 0 } } },
    });

    expect(payload.config).toStrictEqual({});
  });
  it.each([
    {
      name: "passes configured websocket transport through stream options",
      options: {},
      expected: "websocket",
    },
    {
      name: "lets runtime options override configured transport",
      options: { transport: "sse" as const },
      expected: "sse",
    },
  ])("$name", ({ options, expected }) => {
    const { calls, agent } = createOptionsCaptureAgent();
    const cfg = buildModelConfig("openai/gpt-5.4", { transport: "websocket" });
    applyExtraParamsToAgent(agent, cfg, "openai", "gpt-5.4");
    const model = {
      api: "openai-chatgpt-responses",
      provider: "openai",
      id: "gpt-5.4",
    } as Model<"openai-chatgpt-responses">;
    void agent.streamFn?.(model, { messages: [] }, options);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.transport).toBe(expected);
  });

  it("preserves maxTokens: 0 in shared extra params for providers that forward it", () => {
    const { calls, agent } = createOptionsCaptureAgent();
    const cfg = buildModelConfig("openai/gpt-5", {
      maxTokens: 0,
    });

    applyExtraParamsToAgent(agent, cfg, "openai", "gpt-5");

    const model = {
      api: "openai-responses",
      provider: "openai",
      id: "gpt-5",
    } as Model<"openai-responses">;
    const context: Context = { messages: [] };
    void agent.streamFn?.(model, context, {});

    expect(calls).toHaveLength(1);
    expect(calls[0]?.maxTokens).toBe(0);
  });

  it.each([
    {
      name: "injects native Codex web_search for direct openai Responses models",
      search: { enabled: true, mode: "live" as const, allowedDomains: ["example.com"] },
      tools: [{ type: "function", name: "read" }],
      expected: [
        { type: "function", name: "read" },
        {
          type: "web_search",
          external_web_access: true,
          filters: { allowed_domains: ["example.com"] },
        },
      ],
    },
    {
      name: "does not inject duplicate native Codex web_search tools",
      search: { enabled: true, mode: "cached" as const },
      tools: [{ type: "web_search" }],
      expected: [{ type: "web_search" }],
    },
  ])("$name", ({ search, tools, expected }) => {
    const payload = runResponsesPayloadMutationCase({
      cfg: createAuthenticatedNativeSearchConfig(search),
      model: {
        api: "openai-chatgpt-responses",
        provider: "openai",
        id: "gpt-5.4",
      } as Model<"openai-chatgpt-responses">,
      payload: { tools },
    });
    expect(payload.tools).toEqual(expected);
  });

  it("keeps payload unchanged when Codex native search is inactive", () => {
    const payload = runResponsesPayloadMutationCase({
      cfg: {
        tools: {
          web: {
            search: {
              enabled: true,
              openaiCodex: {
                enabled: true,
                mode: "cached",
              },
            },
          },
        },
      },
      model: {
        api: "openai-responses",
        provider: "openai",
        id: "gpt-5",
      } as unknown as Model<"openai-responses">,
      payload: { tools: [{ type: "function", name: "read" }] },
    });

    expect(payload.tools).toEqual([{ type: "function", name: "read" }]);
  });

  it.each([
    {
      name: "composes transport extra-param hooks after provider preparation",
      preparedTransport: "websocket",
      explicitTransport: false,
    },
    {
      name: "passes explicit settings transport to transport extra-param hooks",
      preparedTransport: "auto",
      explicitTransport: true,
    },
  ])("$name", ({ preparedTransport, explicitTransport }) => {
    const resolveProviderExtraParamsForTransport = vi.fn((_params) => ({
      patch: { hookApplied: true },
    }));
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: (params) => ({
        ...params.context.extraParams,
        transport: preparedTransport,
      }),
      resolveProviderExtraParamsForTransport,
      wrapProviderStreamFn: (params) => params.context.streamFn,
    });
    const model = {
      api: "openai-responses",
      provider: "openai",
      id: "gpt-5",
    } as Model<"openai-responses">;
    const effectiveExtraParams = resolvePreparedExtraParams({
      cfg: undefined,
      provider: "openai",
      modelId: "gpt-5",
      ...(explicitTransport
        ? {
            resolvedTransport: resolveExplicitSettingsTransport({
              settingsManager: { getGlobalSettings: () => ({ transport: "websocket" }) },
              sessionTransport: "websocket",
            }),
          }
        : { model, agentDir: "/tmp/agent", workspaceDir: "/tmp/workspace" }),
    });

    expect(effectiveExtraParams.transport).toBe(preparedTransport);
    expect(effectiveExtraParams.hookApplied).toBe(true);
    expect(resolveProviderExtraParamsForTransport).toHaveBeenCalledTimes(1);
    const hookCall = firstTransportHookCall(resolveProviderExtraParamsForTransport);
    const hookContext = hookCall.context as {
      model?: unknown;
      transport?: string;
      agentDir?: string;
      workspaceDir?: string;
    };
    expect(hookContext.transport).toBe("websocket");
    if (!explicitTransport) {
      expect(hookCall.provider).toBe("openai");
      expect(hookContext.model).toBe(model);
      expect(hookContext.agentDir).toBe("/tmp/agent");
      expect(hookContext.workspaceDir).toBe("/tmp/workspace");
    }
  });

  it("applies transport hook parallel_tool_calls patches to request payloads", () => {
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: () => undefined,
      resolveProviderExtraParamsForTransport: () => ({
        patch: {
          parallel_tool_calls: true,
        },
      }),
      wrapProviderStreamFn: (params) => params.context.streamFn,
    });
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-responses",
        provider: "test-openai",
        id: "gpt-compatible",
      } as Model<"openai-responses">,
      payload: {},
    });

    expect(payload.parallel_tool_calls).toBe(true);
  });

  it.each([
    {
      name: "uses prepared transport when session settings did not explicitly set one",
      modelId: "gpt-5.4",
      settings: {},
      expected: "auto",
    },
    {
      name: "keeps explicit session transport over prepared OpenAI defaults",
      modelId: "gpt-5",
      settings: { transport: "sse" as const },
      expected: undefined,
    },
  ])("$name", ({ modelId, settings, expected }) => {
    const effectiveExtraParams = resolvePreparedExtraParams({
      cfg: undefined,
      provider: "openai",
      modelId,
    });
    expect(
      resolveAgentTransportOverride({
        settingsManager: { getGlobalSettings: () => settings },
        effectiveExtraParams,
      }),
    ).toBe(expected);
  });

  it("resolves explicit settings transport from the active session transport", () => {
    expect(
      resolveExplicitSettingsTransport({
        settingsManager: {
          getGlobalSettings: () => ({}),
        },
        sessionTransport: "websocket",
      }),
    ).toBeUndefined();
    expect(
      resolveExplicitSettingsTransport({
        settingsManager: {
          getGlobalSettings: () => ({ transport: "sse" }),
        },
        sessionTransport: "websocket",
      }),
    ).toBe("websocket");
  });

  it("strips prototype pollution keys from extra params overrides", () => {
    const effectiveExtraParams = resolvePreparedExtraParams({
      cfg: undefined,
      provider: "openai",
      modelId: "gpt-5",
      extraParamsOverride: {
        ["__proto__"]: { polluted: true },
        constructor: "blocked",
        prototype: "blocked",
        temperature: 0.2,
      },
    });

    expect(effectiveExtraParams.temperature).toBe(0.2);
    expect(Object.hasOwn(effectiveExtraParams, "__proto__")).toBe(false);
    expect(Object.hasOwn(effectiveExtraParams, "constructor")).toBe(false);
    expect(Object.hasOwn(effectiveExtraParams, "prototype")).toBe(false);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it.each([
    {
      name: "Anthropic Bedrock models",
      model: {
        api: "openai-completions",
        provider: "amazon-bedrock",
        id: "us.anthropic.claude-opus-4-6-v1",
      } as Model<"openai-completions">,
      expected: "long",
    },
    {
      name: "completions with prompt-cache-key support",
      model: {
        api: "openai-completions",
        provider: "omlx-local",
        id: "local_model",
        compat: { supportsPromptCacheKey: true },
      } as Model<"openai-completions">,
      expected: "long",
    },
    {
      name: "completions without prompt-cache-key support",
      model: {
        api: "openai-completions",
        provider: "omlx-local",
        id: "local_model",
      } as Model<"openai-completions">,
      expected: undefined,
    },
    {
      name: "custom Anthropic providers",
      model: {
        api: "anthropic-messages",
        provider: "litellm",
        id: "claude-sonnet-4-6",
      } as Model<"anthropic-messages">,
      expected: "long",
    },
  ])("resolves explicit cache retention for $name", ({ model, expected }) => {
    const { calls, agent } = createOptionsCaptureAgent();
    const cfg = buildModelConfig(`${model.provider}/${model.id}`, { cacheRetention: "long" });
    applyExtraParamsToAgent(
      agent,
      cfg,
      model.provider,
      model.id,
      undefined,
      undefined,
      undefined,
      undefined,
      model.api === "anthropic-messages" ? model : undefined,
    );
    void agent.streamFn?.(model, { messages: [] }, { sessionId: "session-81281" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cacheRetention).toBe(expected);
    expect(calls[0]?.sessionId).toBe("session-81281");
  });

  it("forces store=true for azure-openai provider with openai-responses API (#42800)", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-responses",
        provider: "azure-openai",
        id: "gpt-5-mini",
        baseUrl: "https://myresource.openai.azure.com/openai/v1",
      } as Model<"openai-responses">,
    });
    expect(payload.store).toBe(true);
  });

  it.each([
    {
      name: "direct OpenAI store-enabled requests",
      model: buildResponsesWrapperModel({
        provider: "openai",
        id: "gpt-5",
        baseUrl: "https://api.openai.com/v1",
      }),
      options: {},
      expectedReplay: true,
    },
    {
      name: "Azure OpenAI store-enabled requests",
      model: buildResponsesWrapperModel({
        provider: "azure-openai",
        id: "gpt-5-mini",
        baseUrl: "https://example.openai.azure.com/openai/v1",
      }),
      options: {},
      expectedReplay: true,
    },
    {
      name: "store-capable third-party Responses routes",
      model: buildResponsesWrapperModel({
        provider: "custom-openai-responses",
        id: "store-capable-model",
        baseUrl: "https://custom.example.invalid/v1",
        compat: { supportsStore: true },
      }),
      options: { replayResponsesItemIds: true },
      expectedReplay: true,
    },
    {
      name: "storeless custom Responses routes",
      model: buildResponsesWrapperModel({
        provider: "custom-openai-responses",
        id: "gpt-5.5",
        baseUrl: "https://custom.example.invalid/v1",
        compat: { supportsStore: false },
      }),
      options: {},
      expectedReplay: false,
    },
  ] satisfies Array<{
    name: string;
    model: Model<"openai-responses">;
    options: OpenAIResponsesWrapperOptions;
    expectedReplay: boolean;
  }>)("sets replay item ids for $name", ({ model, options, expectedReplay }) => {
    expect(captureOpenAIResponsesWrapperReplay({ model, options })).toBe(expectedReplay);
  });

  it("injects configured text verbosity into Codex Responses payloads", () => {
    const payload = runResponsesPayloadMutationCase({
      cfg: buildModelConfig("openai/gpt-5.4", { text_verbosity: "high" }),
      model: {
        api: "openai-chatgpt-responses",
        provider: "openai",
        id: "gpt-5.4",
        baseUrl: "https://chatgpt.com/backend-api/codex/responses",
      } as Model<"openai-chatgpt-responses">,
      payload: { store: false, text: { verbosity: "medium" } },
    });
    expect(payload.text).toEqual({ verbosity: "high" });
  });

  it.each([
    [{ text_verbosity: null }, []],
    [{ textVerbosity: null }, []],
    [{ text_verbosity: "noisy" }, ["ignoring invalid OpenAI text verbosity param: noisy"]],
  ] as const)(
    "preserves formatting and reports only invalid verbosity values for %o",
    (params, warnings) => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
      try {
        const payload = runResponsesPayloadMutationCase({
          cfg: buildModelConfig("openai/gpt-5.4", params),
          model: buildResponsesWrapperModel({
            provider: "openai",
            id: "gpt-5.4",
            baseUrl: "https://api.openai.com/v1",
          }),
          payload: { text: { format: { type: "text" } } },
        });
        expect(payload.text).toEqual({ format: { type: "text" } });
        expect(
          warn.mock.calls
            .map(([message]) => message)
            .filter((message) => message.includes("invalid OpenAI text verbosity")),
        ).toEqual(warnings);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("lets null runtime override suppress inherited text verbosity injection", () => {
    const payload = runResponsesPayloadMutationCase({
      cfg: buildModelConfig("openai/gpt-5.4", {
        textVerbosity: "high",
      }),
      extraParamsOverride: {
        text_verbosity: null,
      },
      model: {
        api: "openai-responses",
        provider: "openai",
        id: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
      } as unknown as Model<"openai-responses">,
    });
    expect(payload).not.toHaveProperty("text");
  });

  it("keeps existing context_management when stripping store for supportsStore=false models", () => {
    const payload = runResponsesPayloadMutationCase({
      model: {
        api: "openai-responses",
        provider: "custom-openai-responses",
        id: "gemini-2.5-pro",
        name: "gemini-2.5-pro",
        baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 65_536,
        compat: { supportsStore: false },
      } as unknown as Model<"openai-responses">,
      payload: {
        store: false,
        context_management: [{ type: "compaction", compact_threshold: 12_345 }],
      },
    });
    expect(payload).not.toHaveProperty("store");
    expect(payload.context_management).toEqual([{ type: "compaction", compact_threshold: 12_345 }]);
  });
});
