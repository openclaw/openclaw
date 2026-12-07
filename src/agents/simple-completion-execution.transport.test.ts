import { text as readText } from "node:stream/consumers";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { assert, expect, it, vi } from "vitest";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import "./ai-transport-runtime-host.js";
import { runHostPreparedIsolatedCompletion } from "./host-prepared-isolated-completion.js";
import { resolveIsolatedStreamParams } from "./isolated-completion-model-authority.js";
import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const successResponse =
  'data: {"id":"custom-title","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Custom provider title"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const thinkingError =
  '{"error":{"code":"1210","message":"This model always engages in thinking and cannot be disabled"}}';
const deepseekOff = { thinking: { type: "disabled" } };
const togetherOff = { reasoning: { enabled: false } };
const templateOff = { chat_template_kwargs: { enable_thinking: false } };
const anthropicResponse =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"fixture","usage":{"input_tokens":40,"output_tokens":0}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Custom provider title"}}\n\n' +
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

it.each([
  ["https://provider.invalid", "synthetic-model", "anthropic", undefined, undefined],
  ["https://api.z.ai/api/paas/v4", "glm-5.3-flash", "zhipu", undefined, undefined],
  ["https://open.bigmodel.cn/api/paas/v4", "glm-5.3-flash", "zhipu", undefined, undefined],
  ["https://api.deepseek.com", "deepseek-model", "custom", deepseekOff, undefined],
  ["https://api.together.ai/v1", "together-model", "custom", togetherOff, undefined],
  ["https://proxy.example.com/v1", "qwen-model", "custom", { enable_thinking: false }, "qwen"],
  [
    "http://localhost:8000/v1",
    "qwen-chat-template-model",
    "vllm",
    templateOff,
    "qwen-chat-template",
  ],
] as const)(
  "preserves the off contract and serializes once with exact wire bytes at %s",
  async (baseUrl, id, provider, control, thinkingFormat) => {
    const requests: Record<string, unknown>[] = [];
    let wire = "";
    const model = makeProviderModelFixture({
      baseUrl,
      id,
      provider,
      ...(thinkingFormat ? { compat: { thinkingFormat } } : {}),
      api: provider === "anthropic" ? "anthropic-messages" : "openai-completions",
      reasoning: provider !== "anthropic",
    });
    await withServer(
      (request, response) => {
        void readText(request).then((raw) => {
          wire = raw;
          const body = JSON.parse(raw) as Record<string, unknown>;
          requests.push(body);
          if (
            control === undefined &&
            (body.thinking ||
              body.enable_thinking !== undefined ||
              body.reasoning_effort === "none")
          ) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(thinkingError);
            return;
          }
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(provider === "anthropic" ? anthropicResponse : successResponse);
        });
      },
      async (serverUrl) => {
        const host = getAiTransportHost();
        configureAiTransportHost({
          ...host,
          // Replace only network I/O; retain endpoint inference and the title's execution path.
          buildModelFetch: () => async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            expect(url).toBe(
              `${baseUrl}/${provider === "anthropic" ? "v1/messages" : "chat/completions"}`,
            );
            return await fetch(`${serverUrl}/chat/completions`, init);
          },
        });
        const events: DiagnosticEventPayload[] = [];
        setDiagnosticsEnabledForProcess(true);
        const stop = onTrustedInternalDiagnosticEvent((event) => events.push(event));
        using stringify = vi.spyOn(JSON, "stringify");
        try {
          const result = await completeWithPreparedSimpleCompletionModel({
            model,
            auth: { apiKey: "synthetic-key", mode: "api-key", source: "test" },
            cfg: { plugins: { enabled: false } },
            context: {
              messages: Array.from({ length: 40 }, (_, index) => ({
                role: "user" as const,
                content: `Message ${index}: " \\ \n 🦞\ud800`,
                timestamp: index,
              })),
            },
            options: { reasoning: "off", maxTokens: 4096, strictReasoningTags: true },
          });
          expect(requests).toHaveLength(1);
          const body = requests[0];
          assert(body);
          expect(body).toMatchObject({ model: model.id, stream: true });
          expect(body.max_tokens ?? body.max_completion_tokens).toBe(4096);
          if (control) {
            expect(body).toMatchObject(control);
          } else {
            for (const field of [
              "thinking",
              "enable_thinking",
              "chat_template_kwargs",
              "reasoning_effort",
            ]) {
              expect(body).not.toHaveProperty(field);
            }
          }
          expect(result.stopReason).toBe("stop");
          expect(result.content).toContainEqual({ type: "text", text: "Custom provider title" });
          await waitForDiagnosticEventsDrained();
          expect(events.find((event) => event.type === "model.call.completed")).toMatchObject({
            requestPayloadBytes: Buffer.byteLength(wire, "utf8"),
          });
          expect(
            stringify.mock.calls.filter(([value]) => value?.model === id && value.messages),
          ).toHaveLength(1);
        } finally {
          stop();
          resetDiagnosticEventsForTest();
          configureAiTransportHost(host);
        }
      },
    );
  },
);

it("omits the configured tool choice from a tool-free completion on the wire", async () => {
  const model = makeProviderModelFixture({
    id: "local",
    provider: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.invalid/v1",
  });
  const host = getAiTransportHost();
  const requests: Record<string, unknown>[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      const payload = (await new Request(input, init).json()) as Record<string, unknown>;
      requests.push(payload);
      if ("tool_choice" in payload && !payload.tools) {
        return new Response(
          JSON.stringify({ error: { message: "When using tool_choice, tools must be set." } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(successResponse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const result = await completeWithPreparedSimpleCompletionModel({
      model,
      auth: { apiKey: "synthetic-key", mode: "api-key", source: "test" },
      cfg: {
        plugins: { enabled: false },
        agents: {
          defaults: {
            models: { "custom/local": { params: { extra_body: { tool_choice: "required" } } } },
          },
        },
      },
      context: { messages: [{ role: "user", content: "say hi", timestamp: 0 }] },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("tools");
    expect(requests[0]).not.toHaveProperty("tool_choice");
    expect(result.stopReason).toBe("stop");
    expect(result.content).toContainEqual({ type: "text", text: "Custom provider title" });
  } finally {
    configureAiTransportHost(host);
  }
});

it("sends the isolated task schema to a structured-output model", async () => {
  const model = makeProviderModelFixture({
    id: "local",
    provider: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.invalid/v1",
    compat: { supportsJsonSchemaResponseFormat: true },
  });
  const schema = {
    type: "object",
    properties: { stalled: { type: "boolean" } },
    required: ["stalled"],
  };
  const host = getAiTransportHost();
  let payload: unknown;
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      payload = await new Request(input, init).json();
      return new Response(successResponse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    await runHostPreparedIsolatedCompletion({
      provider: model.provider,
      modelId: model.id,
      authorization: {
        owner: "host",
        model,
        auth: { apiKey: "test", source: "test", mode: "api-key" },
      },
      config: { plugins: { enabled: false } },
      agentId: "main",
      agentDir: "/tmp/agent",
      workspaceDir: "/tmp/workspace",
      systemPrompt: "Return JSON.",
      prompt: "Classify the equipment.",
      timeoutMs: 10_000,
      outputSchema: schema,
    });
    expect(payload).toMatchObject({
      response_format: { type: "json_schema", json_schema: { schema } },
    });
  } finally {
    configureAiTransportHost(host);
  }
});

const recap = { answerTokenBudget: 240 };
it.each([
  { budget: recap, cap: 240 + 1_024 },
  { compat: { maxTokensField: "max_tokens" as const }, budget: recap, cap: 240 + 1_024 },
  { compat: { supportedReasoningEfforts: ["none", "low"] }, budget: recap, cap: 240 },
  { compat: { thinkingFormat: "qwen-chat-template" as const }, budget: recap, cap: 240 },
  // A small context bounds the headroom without cutting the answer cap.
  { budget: recap, cap: "context" as const, contextWindow: 600 },
  // Explicit caller ceilings stay absolute (isolated and plugin-style requests).
  { budget: { answerTokenBudget: 300, streamParams: { maxTokens: 150 } }, cap: 150 },
  { budget: { streamParams: { maxTokens: 240 } }, cap: 240 },
])(
  "reserves thinking room only for private answer budgets when off cannot reach the server: %j",
  async ({ compat, budget, cap, contextWindow = 16_000 }) => {
    const model = makeProviderModelFixture({
      id: "local-reasoner",
      provider: "custom",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8080/v1",
      reasoning: true,
      maxTokens: 8_192,
      contextWindow,
      ...(compat ? { compat } : {}),
    });
    const host = getAiTransportHost();
    let payload: Record<string, unknown> = {};
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (input, init) => {
        payload = (await new Request(input, init).json()) as Record<string, unknown>;
        return new Response(successResponse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      await runHostPreparedIsolatedCompletion({
        provider: model.provider,
        modelId: model.id,
        authorization: {
          owner: "host",
          model,
          auth: { apiKey: "test", source: "test", mode: "api-key" },
        },
        config: { plugins: { enabled: false } },
        agentId: "main",
        agentDir: "/tmp/agent",
        workspaceDir: "/tmp/workspace",
        systemPrompt: "Summarize.",
        prompt: "Recap the run.",
        timeoutMs: 10_000,
        thinkLevel: "off",
        streamParams: resolveIsolatedStreamParams({ ...budget, thinkLevel: "off" }, model),
      });
      if (cap === "context") {
        expect(payload.max_tokens ?? payload.max_completion_tokens).toBeGreaterThan(240);
        expect(payload.max_tokens ?? payload.max_completion_tokens).toBeLessThan(contextWindow);
      } else {
        expect(payload.max_tokens ?? payload.max_completion_tokens).toBe(cap);
      }
      expect(payload.reasoning_effort).toBe(compat?.supportedReasoningEfforts ? "none" : undefined);
      if (compat?.thinkingFormat) {
        expect(payload).toMatchObject(templateOff);
      }
    } finally {
      configureAiTransportHost(host);
    }
  },
);
