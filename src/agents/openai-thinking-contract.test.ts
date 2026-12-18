import { createLlmRuntime } from "@openclaw/ai";
import { Agent, type StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  type Context,
  type Model,
  type SimpleStreamOptions,
  streamSimple,
} from "openclaw/plugin-sdk/llm";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import {
  resolveSupportedThinkingLevelFromProfile,
  resolveThinkingProfile,
} from "../auto-reply/thinking.js";
import { resolveProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import { applyExtraParamsToAgent } from "./embedded-agent-runner/extra-params.js";
import { resolveEmbeddedAgentStream } from "./embedded-agent-runner/stream-resolution.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const openaiModel = {
  api: "openai-responses",
  provider: "openai",
  id: "gpt-5.5",
  input: ["text"],
  reasoning: true,
} as Model<"openai-responses">;

const codexModel = {
  ...openaiModel,
  api: "openai-chatgpt-responses",
  baseUrl: "https://chatgpt.com/backend-api",
} as Model<"openai-chatgpt-responses">;

const codexTestToken = [
  "eyJhbGciOiJub25lIn0",
  "eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF90ZXN0In19",
  "signature",
].join(".");

describe("OpenAI thinking contract", () => {
  it.each([
    { name: "disabled scalar effort", scalar: { supportsReasoningEffort: false } },
    { name: "empty scalar efforts", scalar: { supportedReasoningEfforts: [] } },
  ])("keeps registered binary controls with $name", async ({ scalar }) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "binary-model",
      name: "Binary model",
      provider: "openai",
      api: "openai-completions",
      baseUrl: "https://reasoning.example/v1",
      reasoning: true,
      contextWindow: 32000,
      maxTokens: 1024,
      compat: { thinkingFormat: "qwen-chat-template", ...scalar },
    });
    const profile = resolveThinkingProfile({
      provider: "openai",
      model: model.id,
      catalog: [model],
      agentRuntime: "openclaw",
      providerPolicySource: openAIThinkingPolicyRegistry(),
    });
    const level = resolveSupportedThinkingLevelFromProfile(profile, "high");
    expect(level).toBe("high");
    let payload: unknown;
    const result = await streamSimple(
      model,
      { messages: [{ role: "user", content: "Reply briefly.", timestamp: 0 }] },
      {
        apiKey: "synthetic-unused-key",
        reasoning: level === "off" ? "off" : "high",
        onPayload(value) {
          payload = value;
          throw new Error("captured binary payload");
        },
      },
    ).result();

    expect(result.errorMessage).toBe("captured binary payload");
    expect(payload).toMatchObject({ chat_template_kwargs: { enable_thinking: true } });
    expect(payload).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    expect(profile.levels.map(({ id }) => id)).toContain("high");
  });

  it.each([
    { agentRuntime: "openclaw", nativeUltra: false },
    { agentRuntime: "codex", nativeUltra: true },
  ])("honors Max opt-out with $agentRuntime Ultra provenance", ({ agentRuntime, nativeUltra }) => {
    const profile = resolveThinkingProfile({
      provider: "openai",
      model: "gpt-5.6-sol",
      agentRuntime,
      catalog: [
        {
          provider: "openai",
          id: "gpt-5.6-sol",
          reasoning: true,
          api: agentRuntime === "codex" ? "openai-chatgpt-responses" : "openai-responses",
          thinkingLevelMap: { max: null },
          compat: {
            supportedReasoningEfforts: [
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
              ...(nativeUltra ? ["ultra"] : []),
            ],
          },
        },
      ],
      providerPolicySource: openAIThinkingPolicyRegistry(),
    });

    const levels = profile.levels.map(({ id }) => id);
    expect(levels).not.toContain("max");
    expect(levels).toContain("ultra");
    expect(levels).toContain("high");
  });

  it.each(
    (["managed", "direct"] as const).flatMap((transport) =>
      (
        [
          { thinkingFormat: "qwen", offFallback: undefined, thinkingLevel: undefined },
          { thinkingFormat: "qwen", offFallback: undefined, thinkingLevel: "off" },
          { thinkingFormat: "qwen", offFallback: null, thinkingLevel: "off" },
          { thinkingFormat: "qwen", offFallback: "low", thinkingLevel: "off" },
          { thinkingFormat: "qwen", offFallback: "none", thinkingLevel: "off" },
          { thinkingFormat: "qwen", offFallback: "none", thinkingLevel: "high" },
          { thinkingFormat: "qwen-chat-template", offFallback: undefined, thinkingLevel: "off" },
          { thinkingFormat: "qwen-chat-template", offFallback: "low", thinkingLevel: "off" },
          { thinkingFormat: "qwen-chat-template", offFallback: "none", thinkingLevel: "high" },
        ] as const
      ).map(({ thinkingFormat, offFallback, thinkingLevel }) => ({
        thinkingFormat,
        offFallback,
        thinkingLevel,
        transport,
      })),
    ),
  )(
    "honors Agent $thinkingLevel with off=$offFallback over $transport $thinkingFormat HTTP",
    async ({ thinkingFormat, transport, offFallback, thinkingLevel }) => {
      const payload = await captureHttpProviderPayload({
        api: "openai-completions",
        thinkingFormat,
        transport,
        thinkingLevelMap: { off: offFallback },
        thinkingLevel,
        mode: "agent",
      });
      const thinking = thinkingFormat === "qwen" ? payload : payload.chat_template_kwargs;
      expect(thinking).toMatchObject({
        enable_thinking:
          thinkingLevel === "high" ||
          offFallback === "low" ||
          (offFallback === null && transport === "managed"),
      });
    },
  );

  const qwen38ChatTemplateEfforts = {
    supportedReasoningEfforts: ["low", "medium", "xhigh"],
    reasoningEffortMap: { high: "xhigh" },
  };

  it.each(
    (["managed", "direct"] as const).flatMap((transport) =>
      (
        [
          ["minimal", "low"],
          ["low", "low"],
          ["medium", "medium"],
          ["high", "xhigh"],
          ["xhigh", "xhigh"],
          ["max", "xhigh"],
        ] as const
      ).map(([thinkingLevel, reasoningEffort]) => ({ transport, thinkingLevel, reasoningEffort })),
    ),
  )(
    "maps Agent $thinkingLevel to declared chat-template effort $reasoningEffort over $transport HTTP",
    async ({ transport, thinkingLevel, reasoningEffort }) => {
      const payload = await captureQwenPayload({
        transport,
        thinkingLevel,
      });
      expect(payload.chat_template_kwargs).toMatchObject({
        enable_thinking: true,
        reasoning_effort: reasoningEffort,
      });
      expect(payload).not.toHaveProperty("reasoning_effort");
    },
  );

  it.each(
    (["managed", "direct"] as const).flatMap((transport) =>
      (
        [
          ["known unselected thinking", false, "high", undefined, true],
          ["explicit configured default", true, "high", "xhigh", true],
          ["unknown provenance", undefined, "high", "xhigh", true],
          ["thinking off", true, "off", undefined, false],
        ] as const
      ).map(([caseName, thinkingExplicit, thinkingLevel, expectedEffort, enabled]) => ({
        transport,
        caseName,
        thinkingExplicit,
        thinkingLevel,
        expectedEffort,
        enabled,
      })),
    ),
  )(
    "applies Qwen template provenance for $caseName over $transport HTTP",
    async ({ transport, thinkingExplicit, thinkingLevel, expectedEffort, enabled }) => {
      const payload = await captureQwenPayload({
        transport,
        thinkingLevel,
        thinkingExplicit,
      });
      expect(payload).not.toHaveProperty("openclawThinkingExplicit");
      expect(payload.chat_template_kwargs).toMatchObject({ enable_thinking: enabled });
      if (expectedEffort) {
        expect(payload.chat_template_kwargs).toMatchObject({ reasoning_effort: expectedEffort });
      } else {
        expect(payload).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
      }
    },
  );

  it.each(["managed", "direct"] as const)(
    "keeps non-Qwen scalar effort when provenance is false over %s HTTP",
    async (transport) => {
      const payload = await captureHttpProviderPayload({
        api: "openai-completions",
        reasoningCompat: {
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["low", "medium", "high"],
        },
        transport,
        thinkingLevel: "high",
        thinkingExplicit: false,
        mode: "agent",
      });
      expect(payload.reasoning_effort).toBe("high");
      expect(payload).not.toHaveProperty("chat_template_kwargs");
    },
  );

  it.each(["managed", "direct"] as const)(
    "omits declared chat-template effort when Agent thinking is off over %s HTTP",
    async (transport) => {
      const payload = await captureQwenPayload({
        transport,
        thinkingLevel: "off",
      });
      expect(payload.chat_template_kwargs).toMatchObject({ enable_thinking: false });
      expect(payload).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    },
  );

  it.each(
    (["managed", "direct"] as const).flatMap((transport) =>
      ["qwen3.6-27b", "gpt-5.5"].map((modelId) => ({ transport, modelId })),
    ),
  )(
    "keeps undeclared chat-template thinking binary for $modelId over $transport HTTP",
    async ({ transport, modelId }) => {
      const payload = await captureQwenPayload({
        reasoningCompat: {},
        modelId,
        transport,
        thinkingLevel: "high",
      });
      expect(payload.chat_template_kwargs).toMatchObject({ enable_thinking: true });
      expect(payload).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
      expect(payload).not.toHaveProperty("reasoning_effort");
    },
  );

  it("preserves explicit Agent off when a managed Responses request asks for a summary", async () => {
    for (const thinkingLevel of ["off", "high"] as const) {
      const payload = await captureHttpProviderPayload({
        api: "openai-responses",
        thinkingLevel,
        reasoningSummary: "auto",
        mode: "agent",
      });
      expect(payload.reasoning).toEqual(
        thinkingLevel === "off" ? undefined : { effort: "high", summary: "auto" },
      );
    }
  });

  it.each(["managed", "direct"] as const)(
    "omits declared chat-template effort without a standalone selection over %s HTTP",
    async (transport) => {
      const completions = await captureQwenPayload({
        transport,
        mode: "standalone",
      });
      expect(completions).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
      expect(completions).not.toHaveProperty("openclawThinkingExplicit");
    },
  );

  function captureQwenPayload(params: Partial<Parameters<typeof captureHttpProviderPayload>[0]>) {
    return captureHttpProviderPayload({
      api: "openai-completions",
      thinkingFormat: "qwen-chat-template",
      reasoningCompat: qwen38ChatTemplateEfforts,
      mode: "agent",
      ...params,
    });
  }

  it.each(["direct", "managed"] as const)(
    "preserves compatible V4 wire intent over %s HTTP",
    async (transport) => {
      for (const [provider, modelId] of [
        ["qianfan", "deepseek-v4-pro"],
        ["volcengine-plan", "deepseek-v4-pro"],
        ["volcengine-plan", "deepseek-v4-flash"],
      ] as const) {
        for (const [thinkingLevel, type, effort] of [
          [undefined, "enabled", "high"],
          ["medium", "enabled", "high"],
          ["off", "disabled", undefined],
          ["xhigh", "enabled", "max"],
        ] as const) {
          const body = await captureHttpProviderPayload({
            api: "openai-completions",
            provider,
            modelId,
            transport,
            thinkingLevel,
            mode: thinkingLevel === undefined ? "standalone" : "agent",
          });
          expect(body.model).toBe(modelId);
          expect(body.thinking).toEqual({ type });
          expect(body.reasoning_effort).toBe(effort);
          expect(body).not.toHaveProperty("reasoning");
        }
      }
    },
  );

  it("retains standalone managed defaults when no reasoning option is supplied", async () => {
    const completions = await captureHttpProviderPayload({
      api: "openai-completions",
      thinkingFormat: "qwen-chat-template",
      mode: "standalone",
    });
    expect(completions.chat_template_kwargs).toMatchObject({ enable_thinking: true });
    for (const reasoningSummary of [undefined, "auto"] as const) {
      const responses = await captureHttpProviderPayload({
        api: "openai-responses",
        reasoningSummary,
        mode: "standalone",
      });
      expect(responses.reasoning).toEqual(
        reasoningSummary ? { effort: "high", summary: "auto" } : undefined,
      );
    }
  });

  it.each([openaiModel, codexModel])(
    "serializes $api reasoning from shared simple options",
    async (model) => {
      const payload = await captureProviderPayload({
        model,
        streamFn: streamSimple,
        options: {
          reasoning: "high",
          ...(model.api === "openai-chatgpt-responses" ? { transport: "sse" as const } : {}),
        },
      });

      expect(payload.reasoning).toEqual({ effort: "high", summary: "auto" });
    },
  );

  it.each([undefined, "off"] as const)(
    "leaves direct Codex Responses reasoning absent for %s",
    async (reasoning) => {
      const payload = await captureProviderPayload({
        model: codexModel,
        streamFn: streamSimple,
        options: { transport: "sse", reasoning },
      });

      expect(payload).not.toHaveProperty("reasoning");
    },
  );

  it.each([undefined, "off"] as const)(
    "keeps direct OpenAI Responses reasoning disabled for %s",
    async (reasoning) => {
      const payload = await captureProviderPayload({
        model: openaiModel,
        streamFn: streamSimple,
        options: { reasoning },
      });

      expect(payload.reasoning).toEqual({ effort: "none" });
    },
  );
});

function openAIThinkingPolicyRegistry() {
  const policy = resolveProviderPolicySurface("openai")?.resolveThinkingProfile;
  if (!policy) {
    throw new Error("OpenAI public thinking policy is unavailable");
  }
  return { providers: [{ provider: { id: "openai", resolveThinkingProfile: policy } }] };
}

async function captureHttpProviderPayload(params: {
  provider?: string;
  api: "openai-completions" | "openai-responses";
  thinkingFormat?: "qwen" | "qwen-chat-template";
  reasoningCompat?: {
    supportsReasoningEffort?: boolean;
    supportedReasoningEfforts?: string[];
    reasoningEffortMap?: Record<string, string>;
  };
  modelId?: string;
  transport?: "managed" | "direct";
  thinkingLevelMap?: Model["thinkingLevelMap"];
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  thinkingExplicit?: boolean;
  reasoningSummary?: "auto";
  mode: "agent" | "standalone";
}): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> | undefined;
  await withServer(
    (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        payload = JSON.parse(body) as Record<string, unknown>;
        const event =
          params.api === "openai-completions"
            ? {
                id: "chatcmpl_thinking",
                choices: [
                  { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" },
                ],
              }
            : {
                type: "response.completed",
                response: { id: "resp_thinking", status: "completed", output: [] },
              };
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
      });
    },
    async (baseUrl) => {
      const model = makeProviderModelFixture<"openai-completions" | "openai-responses">({
        id: params.modelId ?? (params.api === "openai-completions" ? "qwen3.6-27b" : "gpt-5.5"),
        name: "Thinking contract model",
        api: params.api,
        provider: params.provider ?? "local-thinking",
        baseUrl: `${baseUrl}/v1`,
        reasoning: true,
        thinkingLevelMap: params.thinkingLevelMap,
        contextWindow: 128_000,
        ...(params.thinkingFormat || params.reasoningCompat
          ? {
              compat: {
                ...(params.thinkingFormat ? { thinkingFormat: params.thinkingFormat } : {}),
                ...(params.reasoningCompat ??
                  (params.thinkingFormat ? { supportsReasoningEffort: false } : {})),
              },
            }
          : {}),
      });
      const providerStream =
        params.transport === "direct"
          ? streamSimple
          : resolveEmbeddedAgentStream({
              llmRuntime: createLlmRuntime(),
              currentStreamFn: undefined,
              model,
              sessionId: "thinking-contract",
              resolvedApiKey: "synthetic-test-key",
            }).streamFn;
      const streamFn: StreamFn = (requestModel, context, options) =>
        providerStream(requestModel, context, {
          ...options,
          ...(params.thinkingExplicit !== undefined
            ? { openclawThinkingExplicit: params.thinkingExplicit }
            : {}),
          apiKey: "synthetic-test-key",
          ...(params.reasoningSummary ? { reasoningSummary: params.reasoningSummary } : {}),
        } as SimpleStreamOptions & { openclawThinkingExplicit?: boolean });
      const wrapped = { streamFn };
      if (params.provider) {
        applyExtraParamsToAgent(
          wrapped,
          {},
          model.provider,
          model.id,
          undefined,
          params.thinkingLevel,
          undefined,
          undefined,
          model,
        );
      }
      if (params.mode === "agent") {
        const agent = new Agent({
          initialState: { model, thinkingLevel: params.thinkingLevel },
          streamFn: wrapped.streamFn,
        });
        await agent.prompt("hello");
        expect(agent.state.errorMessage).toBeUndefined();
      } else {
        const stream = await wrapped.streamFn(model, {
          messages: [{ role: "user", content: "hello", timestamp: 0 }],
        });
        expect((await stream.result()).stopReason).toBe("stop");
      }
    },
  );
  if (!payload) {
    throw new Error("Provider did not receive a request");
  }
  return payload;
}

async function captureProviderPayload<
  TApi extends "openai-responses" | "openai-chatgpt-responses",
>(params: {
  model: Model<TApi>;
  streamFn: (
    model: Model<TApi>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => ReturnType<StreamFn>;
  options: SimpleStreamOptions;
}): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> | undefined;
  const stream = await params.streamFn(
    params.model,
    {
      messages: [{ role: "user", content: "hello", timestamp: 0 }],
    },
    {
      apiKey: params.model.api === "openai-chatgpt-responses" ? codexTestToken : "test-api-key",
      cacheRetention: "none",
      ...params.options,
      onPayload: (value) => {
        payload = structuredClone(value as Record<string, unknown>);
        throw new Error("stop after payload capture");
      },
    },
  );
  const result = await stream.result();
  if (!payload) {
    throw new Error(
      `Provider payload callback was not invoked for ${params.model.api}: ${result.stopReason}: ${result.errorMessage ?? "no error"}`,
    );
  }
  return payload;
}
