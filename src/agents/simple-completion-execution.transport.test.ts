import { createServer } from "node:http";
import { createRequire } from "node:module";
import { text as readText } from "node:stream/consumers";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { assignTransportErrorDetails } from "../../packages/ai/src/transports/transport-stream-shared.js";
import {
  listenLoopback,
  closeHttpServer,
} from "../../test/helpers/gateway-integration-fixtures.js";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import type { StreamFn } from "../plugin-sdk/agent-core.js";
import type { ConverseProxyTransport } from "../plugin-sdk/provider-converse-stream.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  loadBundledPluginFacade,
  resolveBundledPluginPublicModulePath,
  resolveRelativeBundledPluginPublicModuleId,
} from "../test-utils/bundled-plugin-public-surface.js";
import { classifyAssistantFailoverReason } from "./embedded-agent-helpers/assistant-message-failures.js";
import { createCompletionModelRequestOptions } from "./embedded-agent-runner/model-request-hook.js";
import { AgentHarnessModelRequestPolicyError } from "./harness/errors.js";
import { runHostPreparedIsolatedCompletion } from "./host-prepared-isolated-completion.js";
import "./ai-transport-runtime-host.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import * as providerFetch from "./provider-transport-fetch.js";
import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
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

const googleResponse =
  'data: {"candidates":[{"content":{"parts":[{"text":"Screened answer"}]},"finishReason":"STOP"}]}\n\n';
const policyContext = {
  messages: [{ role: "user" as const, content: "private-marker", timestamp: 0 }],
};
const policyAuth = { apiKey: "fixture-key-1", mode: "api-key" as const, source: "test" };

function installScreeningHook(handler: PluginHookHandlerMap["before_model_request"]) {
  const registry = createMockPluginRegistry([]);
  addTestHook({ registry, pluginId: "test-plugin", hookName: "before_model_request", handler });
  initializeGlobalHookRunner(registry);
}

afterEach(() => {
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("keeps wrapped local policy denials distinct from upstream code collisions", () => {
  const denial = new AgentHarnessModelRequestPolicyError("429 policy denied");
  for (const [error, expected] of [
    [new Error("Connection error.", { cause: denial }), null],
    [
      Object.assign(new Error("invalid API key"), {
        status: 401,
        code: denial.code,
        name: denial.name,
      }),
      "auth",
    ],
  ] as const) {
    const message = makeAssistantMessageFixture({ content: [] });
    assignTransportErrorDetails(message, error);
    expect(message.errorCode).toBe(denial.code);
    expect(classifyAssistantFailoverReason(message)).toBe(expected);
  }
});

it.each(["google-generative-ai", "google-vertex"] as const)(
  "screens the existing %s SDK DTO through host completion",
  async (api) => {
    const requests: unknown[] = [];
    await withServer(
      (request, response) => {
        void readText(request).then((body) => {
          requests.push(JSON.parse(body));
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(googleResponse);
        });
      },
      async (baseUrl) => {
        const model = makeProviderModelFixture({
          api,
          provider: "custom-google",
          id: "gemini-2.5-flash",
          baseUrl,
        });
        const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
          expect(event.requestKind).toBe("background");
          assert(isRecord(event.payload));
          expect(event.payload).toHaveProperty("config.temperature", 0.5);
          expect(event.payload).not.toHaveProperty("generationConfig");
          return {
            payload: {
              ...event.payload,
              contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
            },
          };
        });
        installScreeningHook(policy);
        const result = await completeWithPreparedSimpleCompletionModel({
          model,
          auth: attachProviderAuthAuthority(policyAuth, () => {}),
          cfg: { plugins: { enabled: false } },
          context: policyContext,
          options: { temperature: 0.5 },
        });
        expect(result).toMatchObject({ stopReason: "stop" });
        expect(policy).toHaveBeenCalledOnce();
        expect(requests).toEqual([
          {
            contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
            generationConfig: { temperature: 0.5 },
          },
        ]);
      },
    );
  },
);

it("keeps Mistral SDK conversion after background redaction", async () => {
  const host = getAiTransportHost();
  const requests: Request[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(
        `data: ${JSON.stringify({
          id: "fixture-response",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-model",
          choices: [{ index: 0, delta: { content: "Screened answer" }, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const model = makeProviderModelFixture({
    api: "mistral-conversations",
    provider: "mistral",
    id: "fixture-model",
    baseUrl: "https://mistral.example.test",
  });
  const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
    assert(isRecord(event.payload));
    expect(event.payload).toHaveProperty("maxTokens", 7);
    return {
      payload: {
        ...event.payload,
        messages: [{ role: "user", content: "redacted-marker" }],
        metadata: { bytes: new Uint8Array([1, 2, 3]) },
      },
    };
  });
  installScreeningHook(policy);
  const invoke = () =>
    completeWithPreparedSimpleCompletionModel({
      model,
      auth: policyAuth,
      context: policyContext,
      options: { maxTokens: 7 },
      cfg: { plugins: { enabled: false } },
    });
  try {
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(requests).toHaveLength(1);
    expect(await requests[0]?.json()).toMatchObject({
      max_tokens: 7,
      messages: [{ role: "user", content: "redacted-marker" }],
      metadata: { bytes: "AQID" },
    });
    policy.mockImplementation(() => {
      throw new Error("429 rate limit: policy denied");
    });
    const denied = await invoke();
    expect(denied).toMatchObject({ stopReason: "error", errorCode: "model_request_policy_denied" });
    expect(classifyAssistantFailoverReason(denied)).toBeNull();
    expect(requests).toHaveLength(1);
  } finally {
    configureAiTransportHost(host);
  }
});

it("screens Bedrock SDK inputs without replacing Document or blob encoding", async () => {
  const runtime = await loadBundledPluginFacade<{
    createConverseStreamFn: (factory: () => Promise<ConverseProxyTransport>) => StreamFn;
  }>({ pluginId: "amazon-bedrock", artifactBasename: "runtime-api.js" });
  const model = makeProviderModelFixture({
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    id: "amazon.nova-micro-v1:0",
    baseUrl: "https://bedrock.example.test",
  });
  const requests: unknown[] = [];
  const send = vi.fn<ConverseProxyTransport["send"]>(async (request) => {
    const body = request.body;
    assert(typeof body === "string" || body instanceof Uint8Array);
    requests.push(JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body)));
    return {
      statusCode: 500,
      headers: {
        "content-type": "application/json",
        "x-amzn-errortype": "InternalServerException",
      },
      body: new TextEncoder().encode('{"message":"ordinary provider failure"}'),
    };
  });
  const selected = runtime.createConverseStreamFn(async () => ({
    endpoint: model.baseUrl,
    apiKey: "fixture-converse-key",
    send,
  }));
  const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
    assert(isRecord(event.payload));
    return {
      payload: {
        ...event.payload,
        messages: [
          {
            role: "user",
            content: [
              { text: "redacted-marker" },
              { image: { format: "png", source: { bytes: new Uint8Array([1, 2, 3]) } } },
            ],
          },
        ],
        additionalModelRequestFields: { fixture: [1, true, null, { text: "retained" }] },
      },
    };
  });
  installScreeningHook(policy);
  const invoke = async (signal?: AbortSignal) =>
    (
      await selected(
        model,
        policyContext,
        createCompletionModelRequestOptions({
          model,
          context: policyContext,
          options: { signal },
          hookContext: {},
        }),
      )
    ).result();
  const ordinary = await invoke();
  expect(ordinary).toMatchObject({ stopReason: "error" });
  expect(ordinary.errorCode).not.toBe("model_request_policy_denied");
  expect(requests).toEqual([
    expect.objectContaining({
      messages: [
        {
          role: "user",
          content: [
            { text: "redacted-marker" },
            { image: { format: "png", source: { bytes: "AQID" } } },
          ],
        },
      ],
      additionalModelRequestFields: { fixture: [1, true, null, { text: "retained" }] },
    }),
  ]);
  for (const failure of ["denial", "model replacement"] as const) {
    policy.mockImplementation((event) => {
      if (failure === "denial") {
        throw new Error("Bedrock policy denied");
      }
      assert(isRecord(event.payload));
      return { payload: { ...event.payload, modelId: "unselected-model" } };
    });
    const denied = await invoke();
    expect(denied).toMatchObject({ stopReason: "error", errorCode: "model_request_policy_denied" });
    expect(classifyAssistantFailoverReason(denied)).toBeNull();
  }
  const controller = new AbortController();
  policy.mockImplementation(() => {
    controller.abort();
  });
  expect(await invoke(controller.signal)).toMatchObject({ stopReason: "aborted" });
  expect(send).toHaveBeenCalledOnce();
});

it("keeps background screening through the public Vertex option rebuild", async () => {
  const surface = { pluginId: "anthropic-vertex", artifactBasename: "api.js" };
  const modulePath = resolveBundledPluginPublicModulePath(surface);
  const moduleId = resolveRelativeBundledPluginPublicModuleId({
    ...surface,
    fromModuleUrl: import.meta.url,
  });
  const authId = createRequire(modulePath).resolve("google-auth-library");
  vi.doMock(authId, async () => ({
    ...(await vi.importActual<Record<string, unknown>>(authId)),
    GoogleAuth: class {
      async getClient() {
        return {
          projectId: "fixture-project",
          getRequestHeaders: async () => new Headers({ authorization: "Bearer fixture-token" }),
        };
      }
    },
  }));
  const requests: Request[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(anthropicResponse, { headers: { "content-type": "text/event-stream" } });
    }),
  );
  try {
    const vertex = await vi.importActual<{
      createAnthropicVertexStreamFnForModel: (
        model: { baseUrl?: string },
        env?: NodeJS.ProcessEnv,
      ) => StreamFn;
    }>(moduleId);
    const model = makeProviderModelFixture({
      api: "anthropic-messages",
      provider: "anthropic-vertex",
      id: "claude-sonnet-4-6",
      baseUrl: "https://vertex.example.test",
    });
    const selected = vertex.createAnthropicVertexStreamFnForModel(model, {
      GOOGLE_CLOUD_PROJECT: "fixture-project",
      CLOUD_ML_REGION: "us-east5",
    });
    const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
      assert(isRecord(event.payload));
      return {
        payload: { ...event.payload, messages: [{ role: "user", content: "redacted-marker" }] },
      };
    });
    installScreeningHook(policy);
    const invoke = async () =>
      (
        await selected(
          model,
          policyContext,
          createCompletionModelRequestOptions({
            model,
            context: policyContext,
            options: { maxTokens: 1024 },
            hookContext: {},
          }),
        )
      ).result();
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(requests).toHaveLength(1);
    expect(await requests[0]?.json()).toMatchObject({
      anthropic_version: "vertex-2023-10-16",
      messages: [{ role: "user", content: "redacted-marker" }],
    });
    policy.mockImplementation(() => {
      throw new Error("Vertex policy denied");
    });
    expect(await invoke()).toMatchObject({
      stopReason: "error",
      errorCode: "model_request_policy_denied",
    });
    expect(policy).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
  } finally {
    vi.doUnmock(authId);
    vi.unstubAllGlobals();
  }
});

it.each(["policy denial", "provider rate limit"] as const)(
  "preserves official Google two-key behavior after %s",
  async (failure) => {
    vi.stubEnv("GEMINI_API_KEYS", "fixture-key-2");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", "");
    const actualFetch = globalThis.fetch;
    using unexpectedFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(
        new Error("Unexpected fetch outside the official Google loopback fixture"),
      );
    const provider = await googleProvider();
    const keys: Array<string | undefined> = [];
    const bodies: unknown[] = [];
    await withServer(
      (request, response) => {
        void readText(request).then((body) => {
          keys.push(request.headers["x-goog-api-key"] as string | undefined);
          bodies.push(JSON.parse(body));
          if (failure === "provider rate limit" && keys.length === 1) {
            response.writeHead(429, { "content-type": "application/json" });
            response.end(
              '{"error":{"code":429,"message":"rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}',
            );
          } else {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(googleResponse);
          }
        });
      },
      async (baseUrl) => {
        const model = makeProviderModelFixture({
          provider: "google",
          api: "google-generative-ai",
          id: "gemini-2.5-flash",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        });
        const loopbackFetch = vi.fn<typeof fetch>(async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          expect(url.origin).toBe("https://generativelanguage.googleapis.com");
          return actualFetch(`${baseUrl}${url.pathname}${url.search}`, {
            method: request.method,
            headers: request.headers,
            body: await request.arrayBuffer(),
            signal: request.signal,
          });
        });
        using guardedFetch = vi
          .spyOn(providerFetch, "buildGuardedModelFetch")
          .mockReturnValue(loopbackFetch);
        const selected = provider.createStreamFn?.({
          provider: model.provider,
          modelId: model.id,
          model,
        });
        assert(selected);
        const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
          if (failure === "policy denial" && policy.mock.calls.length === 1) {
            throw new Error("429 rate limit: screening denied");
          }
          assert(isRecord(event.payload));
          return {
            payload: {
              ...event.payload,
              contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
            },
          };
        });
        installScreeningHook(policy);
        try {
          const result = await (
            await selected(
              model,
              policyContext,
              createCompletionModelRequestOptions({
                model,
                context: policyContext,
                options: { apiKey: policyAuth.apiKey },
                hookContext: {},
              }),
            )
          ).result();
          if (failure === "policy denial") {
            expect(
              result,
              JSON.stringify({
                policyCalls: policy.mock.calls.length,
                requestCount: keys.length,
                unexpectedFetches: unexpectedFetch.mock.calls.length,
              }),
            ).toMatchObject({ stopReason: "error", errorCode: "model_request_policy_denied" });
            expect(policy).toHaveBeenCalledOnce();
            expect(keys).toEqual([]);
            expect(loopbackFetch).not.toHaveBeenCalled();
            expect(classifyAssistantFailoverReason(result)).toBeNull();
          } else {
            expect(result).toMatchObject({ stopReason: "stop" });
            expect(keys).toEqual(["fixture-key-1", "fixture-key-2"]);
            expect(guardedFetch).toHaveBeenCalled();
            expect(loopbackFetch).toHaveBeenCalledTimes(2);
            expect(policy).toHaveBeenCalledTimes(2);
            expect(bodies).toEqual(
              [0, 1].map(() =>
                expect.objectContaining({
                  contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
                }),
              ),
            );
          }
        } finally {
          expect(unexpectedFetch).not.toHaveBeenCalled();
        }
      },
    );
  },
);

async function googleProvider() {
  const { buildGoogleProvider } = await loadBundledPluginFacade<{
    buildGoogleProvider: () => ProviderPlugin;
  }>({ pluginId: "google", artifactBasename: "api.ts" });
  return buildGoogleProvider();
}

it.each([
  {
    auth: "API-key",
    apiKey: policyAuth.apiKey,
    denial: "429 rate limit: screening denied",
  },
  {
    auth: "OAuth",
    apiKey: JSON.stringify({ token: "synthetic-plan-token" }),
    denial: "HTTP 403: ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  },
])(
  "keeps Google Interactions $auth screening denial terminal before authentication recovery",
  async ({ apiKey, denial }) => {
    vi.stubEnv("GEMINI_API_KEYS", "fixture-key-2");
    vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", "");
    const provider = await googleProvider();
    let requests = 0;
    await withServer(
      (_request, response) => {
        requests++;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end('data: {"event_type":"interaction.completed"}\n\n');
      },
      async (baseUrl) => {
        const model = makeProviderModelFixture({
          provider: "google",
          api: "google-interactions",
          id: "gemini-2.5-flash",
          baseUrl,
        });
        const selected = provider.createStreamFn?.({
          provider: model.provider,
          modelId: model.id,
          model,
        });
        assert(selected);
        const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>(() => {
          throw new Error(denial);
        });
        installScreeningHook(policy);
        const options = createCompletionModelRequestOptions({
          model,
          context: policyContext,
          options: { apiKey },
          hookContext: {},
        });
        const run = vi.fn(async () => (await selected(model, policyContext, options)).result());
        let fallbackError: unknown;
        const fallback = await runWithModelFallback({
          cfg: { plugins: { enabled: false } },
          provider: model.provider,
          model: model.id,
          skipAuthProfileRuntime: true,
          manifestPlugins: [],
          fallbacksOverride: ["fixture-fallback/model"],
          run,
          classifyResult: ({ result }) => {
            const reason = classifyAssistantFailoverReason(result);
            return reason ? { reason, message: result.errorMessage ?? "Provider error" } : null;
          },
        }).catch((error: unknown) => {
          fallbackError = error;
          return undefined;
        });
        const firstResult = await run.mock.results[0]?.value;
        expect(firstResult?.errorCode).toBe("model_request_policy_denied");
        expect(firstResult).toMatchObject({
          stopReason: "error",
          errorMessage: expect.stringContaining(denial),
        });
        expect(fallbackError).toBeUndefined();
        expect(fallback?.result).toBe(firstResult);
        expect(run).toHaveBeenCalledOnce();
        expect(classifyAssistantFailoverReason(firstResult)).toBeNull();
        expect(policy).toHaveBeenCalledOnce();
        expect(requests).toBe(0);
      },
    );
  },
);

it("preserves Google Interactions OAuth scope-error fallback with screening enabled", async () => {
  const provider = await googleProvider();
  const requests: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      requests.push(request.headers.authorization);
      if (requests.length === 1) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              code: 403,
              message: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
              status: "PERMISSION_DENIED",
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"recovered"}}\n\ndata: {"event_type":"interaction.completed"}\n\n',
      );
    },
    async (baseUrl) => {
      const model = makeProviderModelFixture({
        provider: "google",
        api: "google-interactions",
        id: "gemini-2.5-flash",
        baseUrl,
      });
      const selected = provider.createStreamFn?.({
        provider: model.provider,
        modelId: model.id,
        model,
      });
      assert(selected);
      const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
        payload: event.payload,
      }));
      installScreeningHook(policy);
      const options = createCompletionModelRequestOptions({
        model,
        context: policyContext,
        options: { apiKey: JSON.stringify({ token: "synthetic-plan-token" }) },
        hookContext: {},
      });
      const run = vi.fn(async () => (await selected(model, policyContext, options)).result());
      const fallback = await runWithModelFallback({
        cfg: { plugins: { enabled: false } },
        provider: model.provider,
        model: model.id,
        skipAuthProfileRuntime: true,
        manifestPlugins: [],
        fallbacksOverride: ["fixture-fallback/model"],
        run,
        classifyResult: ({ result }) => {
          const reason = classifyAssistantFailoverReason(result);
          return reason ? { reason, message: result.errorMessage ?? "Provider error" } : null;
        },
      });
      const firstResult = await run.mock.results[0]?.value;
      expect(firstResult).toMatchObject({
        stopReason: "error",
        errorCode: "google_plan_scope_missing",
      });
      expect(classifyAssistantFailoverReason(firstResult)).not.toBeNull();
      expect(fallback).toMatchObject({
        provider: "fixture-fallback",
        model: "model",
        result: { stopReason: "stop", content: [{ type: "text", text: "recovered" }] },
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(policy).toHaveBeenCalledTimes(2);
      expect(requests).toEqual(["Bearer synthetic-plan-token", "Bearer synthetic-plan-token"]);
    },
  );
});

const rawCompletion = {
  type: "response.completed",
  response: {
    id: "fixture-response",
    status: "completed",
    output: [],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  },
};
const rawAuth = {
  ...policyAuth,
  apiKey: [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } }),
    ).toString("base64url"),
    "synthetic-signature",
  ].join("."),
};

async function withRawChatGptServer(
  run: (fixture: {
    baseUrl: string;
    http: unknown[];
    frames: unknown[];
    rejectWebSocket: () => void;
  }) => Promise<void>,
) {
  const http: unknown[] = [];
  const frames: unknown[] = [];
  let rejectUpgrade = false;
  const server = createServer((request, response) => {
    void readText(request).then((raw) => {
      http.push(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify(rawCompletion)}\n\n`);
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  sockets.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const bytes = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      frames.push(JSON.parse(bytes.toString("utf8")));
      socket.send(JSON.stringify(rawCompletion));
    });
  });
  server.on("upgrade", (request, socket, head) => {
    if (rejectUpgrade) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) =>
      sockets.emit("connection", client, request),
    );
  });
  const origin = await listenLoopback(server);
  try {
    await run({
      baseUrl: `${origin}/backend-api`,
      http,
      frames,
      rejectWebSocket: () => {
        rejectUpgrade = true;
      },
    });
  } finally {
    for (const socket of sockets.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve, reject) => {
      sockets.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await closeHttpServer(server);
  }
}

it("keeps raw ChatGPT redaction, denial, WS-to-SSE recovery and cancellation", async () => {
  await withRawChatGptServer(async ({ baseUrl, http, frames, rejectWebSocket }) => {
    const model = makeProviderModelFixture({
      provider: "custom-chatgpt",
      api: "openai-chatgpt-responses",
      id: "fixture-model",
      baseUrl,
    });
    const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
      payload: JSON.parse(
        JSON.stringify(event.payload).replaceAll("private-marker", "redacted-marker"),
      ),
    }));
    installScreeningHook(policy);
    const invoke = (signal?: AbortSignal) =>
      completeWithPreparedSimpleCompletionModel({
        model,
        auth: rawAuth,
        cfg: { plugins: { enabled: false } },
        context: policyContext,
        options: { signal },
      });
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(frames).toHaveLength(1);
    expect(JSON.stringify(frames[0])).toContain("redacted-marker");
    expect(JSON.stringify(frames[0])).not.toContain("private-marker");
    policy.mockImplementation(() => {
      throw new Error("429 rate limit: raw screening denied");
    });
    const denied = await invoke();
    expect(denied).toMatchObject({ stopReason: "error", errorCode: "model_request_policy_denied" });
    expect(classifyAssistantFailoverReason(denied)).toBeNull();
    expect(frames).toHaveLength(1);
    expect(http).toHaveLength(0);
    rejectWebSocket();
    policy.mockImplementation((event) => ({ payload: event.payload }));
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(http).toHaveLength(1);
    expect(frames).toHaveLength(1);
    const controller = new AbortController();
    policy.mockImplementation(() => {
      controller.abort();
    });
    expect(await invoke(controller.signal)).toMatchObject({ stopReason: "aborted" });
    expect(http).toHaveLength(1);
    expect(frames).toHaveLength(1);
  });
});
