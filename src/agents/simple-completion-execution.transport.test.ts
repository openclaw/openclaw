import { createServer } from "node:http";
import { text as readText } from "node:stream/consumers";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import {
  claimConversationProviderState,
  cleanupSessionResources,
} from "@openclaw/ai/internal/session-resources";
import { PROVIDER_STATE_SCOPE } from "@openclaw/ai/provider-types";
import { afterEach, assert, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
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
import { getApiProvider } from "../plugin-sdk/llm.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import { createPluginRuntimeMock } from "../plugin-sdk/plugin-test-runtime.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import type { OpenClawPluginApi, ProviderPlugin } from "../plugins/types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { classifyAssistantFailoverReason } from "./embedded-agent-helpers/assistant-message-failures.js";
import {
  createCompletionModelRequestOptions,
  wrapStreamFnWithModelRequestGate,
} from "./embedded-agent-runner/model-request-hook.js";
import { runHostPreparedIsolatedCompletion } from "./host-prepared-isolated-completion.js";
import "./ai-transport-runtime-host.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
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
  addTestHook({
    registry,
    pluginId: "test-plugin",
    hookName: "before_model_request",
    handler,
  });
  initializeGlobalHookRunner(registry);
}

afterEach(() => {
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
});

it.each(["google-generative-ai", "google-vertex"] as const)(
  "screens converted %s SDK wire bytes through host completion without a provider stream",
  async (api) => {
    const requests: Record<string, unknown>[] = [];
    let status = 200;
    await withServer(
      (request, response) => {
        void readText(request).then((raw) => {
          requests.push(JSON.parse(raw));
          response.writeHead(status, {
            "content-type": status === 200 ? "text/event-stream" : "application/json",
          });
          response.end(
            status === 200
              ? googleResponse
              : '{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"ordinary SDK provider error"}}',
          );
        });
      },
      async (baseUrl) => {
        const model = makeProviderModelFixture({
          api,
          provider: "custom-google",
          id: "gemini-2.5-flash",
          baseUrl,
        });
        const host = getAiTransportHost();
        const auth = attachProviderAuthAuthority(policyAuth, () => {});
        const managedModel = attachProviderAuthAuthority(model, () => {});
        expect(host.requiresManagedTransport(managedModel, "fetch")).toBe(true);
        expect(
          host.plugin.resolveProviderStream({
            provider: model.provider,
            config: { plugins: { enabled: false } },
            context: { provider: model.provider, modelId: model.id, model },
          }),
        ).toBeUndefined();
        const screened: unknown[] = [];
        const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => {
          expect(event.requestKind).toBe("background");
          screened.push(event.payload);
          const payload = event.payload as Record<string, unknown>;
          return {
            payload: {
              ...payload,
              contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
              generationConfig: { temperature: 0.25 },
            },
          };
        });
        installScreeningHook(policy);
        const invoke = (signal?: AbortSignal) =>
          completeWithPreparedSimpleCompletionModel({
            model,
            auth,
            cfg: { plugins: { enabled: false } },
            context: policyContext,
            options: { temperature: 0.5, signal },
          });
        expect(await invoke()).toMatchObject({
          stopReason: "stop",
          content: [{ type: "text", text: "Screened answer" }],
        });
        expect(screened).toHaveLength(1);
        expect(screened[0]).toMatchObject({
          generationConfig: { temperature: 0.5 },
          contents: [{ role: "user", parts: [{ text: "private-marker" }] }],
        });
        expect(screened[0]).not.toHaveProperty("config");
        expect(requests).toEqual([
          {
            contents: [{ role: "user", parts: [{ text: "redacted-marker" }] }],
            generationConfig: { temperature: 0.25 },
          },
        ]);
        policy.mockImplementation((event) => ({
          payload: { ...(event.payload as object), unencodable: 1n },
        }));
        const unencodable = await invoke();
        expect(unencodable).toMatchObject({
          stopReason: "error",
          errorCode: "model_request_policy_denied",
        });
        expect(classifyAssistantFailoverReason(unencodable)).toBeNull();
        expect(requests).toHaveLength(1);
        policy.mockImplementation(() => {
          throw new Error("429 rate limit: screening denied");
        });
        const denied = await invoke();
        expect(denied).toMatchObject({
          stopReason: "error",
          errorCode: "model_request_policy_denied",
          errorMessage: expect.stringContaining("screening denied"),
        });
        expect(classifyAssistantFailoverReason(denied)).toBeNull();
        expect(policy).toHaveBeenCalledTimes(3);
        expect(requests).toHaveLength(1);
        const entered = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        policy.mockImplementation(async (event) => {
          entered.resolve();
          await released.promise;
          return { payload: event.payload };
        });
        const controller = new AbortController();
        const cancelled = invoke(controller.signal);
        await entered.promise;
        controller.abort();
        try {
          expect(await cancelled).toMatchObject({ stopReason: "aborted" });
          expect(requests).toHaveLength(1);
        } finally {
          released.resolve();
          await cancelled;
        }
        resetGlobalHookRunner();
        expect(await invoke()).toMatchObject({ stopReason: "stop" });
        expect(requests[1]).toMatchObject({
          contents: [{ role: "user", parts: [{ text: "private-marker" }] }],
          generationConfig: { temperature: 0.5 },
        });
        status = 400;
        const ordinary = await invoke();
        expect(ordinary).toMatchObject({
          stopReason: "error",
          errorMessage: expect.stringContaining("ordinary SDK provider error"),
        });
        expect(ordinary.errorCode).not.toBe("model_request_policy_denied");
        expect(requests).toHaveLength(3);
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

it("keeps Google's post-screening size limit terminal without reclassifying the original limit", async () => {
  const provider = await googleProvider();
  let requests = 0;
  await withServer(
    (_request, response) => {
      requests++;
      response.end();
    },
    async (baseUrl) => {
      const model = makeProviderModelFixture({
        provider: "google",
        api: "google-generative-ai",
        id: "gemini-2.5-flash",
        baseUrl,
      });
      const selected = provider.createStreamFn?.({
        provider: model.provider,
        modelId: model.id,
        model,
      });
      assert(selected);
      const oversized = "x".repeat(20_000_000);
      const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
        payload: { ...(event.payload as object), expanded: oversized },
      }));
      installScreeningHook(policy);
      const options = createCompletionModelRequestOptions({
        model,
        context: policyContext,
        options: { apiKey: policyAuth.apiKey },
        hookContext: {},
      });
      const result = await (await selected(model, policyContext, options)).result();
      expect(result).toMatchObject({
        stopReason: "error",
        errorCode: "model_request_policy_denied",
        errorMessage: expect.stringContaining("smaller than 20000000"),
      });
      expect(policy).toHaveBeenCalledOnce();
      expect(requests).toBe(0);
      policy.mockClear();
      const original = { messages: [{ role: "user" as const, content: oversized, timestamp: 0 }] };
      const originalOptions = createCompletionModelRequestOptions({
        model,
        context: original,
        options: { apiKey: policyAuth.apiKey },
        hookContext: {},
      });
      const rejected = await (await selected(model, original, originalOptions)).result();
      expect(rejected).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("smaller than 20000000"),
      });
      expect(rejected.errorCode).not.toBe("model_request_policy_denied");
      expect(policy).not.toHaveBeenCalled();
      expect(requests).toBe(0);
    },
  );
});

it("guards Ollama serialization through its registered wrapped owner before local-service acquisition", async () => {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register: (api: OpenClawPluginApi) => void };
  }>({ pluginId: "ollama", artifactBasename: "index.ts" });
  const providers: ProviderPlugin[] = [];
  const runtime = createPluginRuntimeMock();
  vi.mocked(runtime.llm.acquireLocalService).mockResolvedValue(undefined);
  plugin.register(
    createTestPluginApi({ runtime, registerProvider: (provider) => providers.push(provider) }),
  );
  const provider = providers.find((item) => item.id === "ollama");
  assert(provider);
  const requests: Record<string, unknown>[] = [];
  await withServer(
    (request, response) => {
      void readText(request).then((raw) => {
        const payload = JSON.parse(raw);
        requests.push(payload);
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(
          JSON.stringify({
            model: payload.model,
            message: { role: "assistant", content: "Screened answer" },
            done: true,
            done_reason: "stop",
          }) + "\n",
        );
      });
    },
    async (baseUrl) => {
      const model = makeProviderModelFixture<"ollama">({
        provider: "ollama",
        api: "ollama",
        id: "deepseek-r1:8b",
        reasoning: true,
        thinkingLevelMap: { off: "true" },
        baseUrl,
      });
      const registration = {
        provider: model.provider,
        modelId: model.id,
        model,
        config: {
          models: {
            providers: {
              ollama: { api: "ollama" as const, baseUrl, models: [model] },
            },
          },
        },
      };
      const native = provider.createStreamFn?.(registration);
      assert(native);
      const selected =
        provider.wrapStreamFn?.({ ...registration, streamFn: native, thinkingLevel: "high" }) ??
        native;
      const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
        payload: { ...(event.payload as object), unencodable: 1n },
      }));
      installScreeningHook(policy);
      const invoke = () =>
        selected(
          model,
          policyContext,
          createCompletionModelRequestOptions({
            model,
            context: policyContext,
            options: { apiKey: policyAuth.apiKey, reasoning: "off" },
            hookContext: {},
          }),
        );
      const result = await (await invoke()).result();
      expect(result).toMatchObject({
        stopReason: "error",
        errorCode: "model_request_policy_denied",
      });
      expect(classifyAssistantFailoverReason(result)).toBeNull();
      expect(policy).toHaveBeenCalledOnce();
      expect(runtime.llm.acquireLocalService).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      policy.mockImplementation((event) => ({
        payload: { ...(event.payload as object), think: false },
      }));
      expect(await (await invoke()).result()).toMatchObject({ stopReason: "stop" });
      expect(requests[0]).toMatchObject({ think: true });
      expect(runtime.llm.acquireLocalService).toHaveBeenCalledOnce();
    },
  );
});

it.each(["google-generative-ai", "google-vertex"] as const)(
  "screens %s SDK extraBody after conversion without changing foreground DTO hooks",
  async (api) => {
    const requests: Record<string, unknown>[] = [];
    await withServer(
      (request, response) => {
        void readText(request).then((raw) => {
          requests.push(JSON.parse(raw));
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(googleResponse);
        });
      },
      async (baseUrl) => {
        const model = attachProviderAuthAuthority(
          makeProviderModelFixture({
            api,
            provider: "custom-google",
            id: "gemini-2.5-flash",
            baseUrl,
          }),
          () => {},
        );
        const stream = getApiProvider(api);
        assert(stream);
        const screened: unknown[] = [];
        installScreeningHook((event) => {
          screened.push(event.payload);
          return { payload: { ...(event.payload as object), sdkExtra: "redacted-marker" } };
        });
        const options = createCompletionModelRequestOptions({
          model,
          context: policyContext,
          hookContext: {},
          options: {
            apiKey: policyAuth.apiKey,
            temperature: 0.5,
            onPayload: (payload) => {
              const request = payload as { config: Record<string, unknown> };
              return {
                ...request,
                config: {
                  ...request.config,
                  httpOptions: { extraBody: { sdkExtra: "private-marker" } },
                },
              };
            },
          },
        });
        const result = await stream.streamSimple(model, policyContext, options).result();
        expect(result).toMatchObject({ stopReason: "stop" });
        expect(screened).toHaveLength(1);
        expect(screened[0]).toMatchObject({
          sdkExtra: "private-marker",
          generationConfig: { temperature: 0.5 },
        });
        expect(screened[0]).not.toHaveProperty("config");
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          sdkExtra: "redacted-marker",
          generationConfig: { temperature: 0.5 },
        });
        screened.length = 0;
        installScreeningHook((event) => {
          expect(event.requestKind).toBe("turn");
          screened.push(event.payload);
          const request = event.payload as { config: Record<string, unknown> };
          return {
            payload: {
              ...request,
              config: {
                ...request.config,
                temperature: 0.25,
                httpOptions: { extraBody: { sdkExtra: "foreground-marker" } },
              },
            },
          };
        });
        const foreground = wrapStreamFnWithModelRequestGate(stream.streamSimple, {}, "turn");
        const foregroundResult = await (
          await foreground(model, policyContext, { apiKey: policyAuth.apiKey, temperature: 0.5 })
        ).result();
        expect(foregroundResult).toMatchObject({ stopReason: "stop" });
        expect(screened).toHaveLength(1);
        expect(screened[0]).toMatchObject({ config: { temperature: 0.5 } });
        expect(screened[0]).not.toHaveProperty("generationConfig");
        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
          sdkExtra: "foreground-marker",
          generationConfig: { temperature: 0.25 },
        });
      },
    );
  },
);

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
    closed: Promise<void>[];
    rejectWebSocket: () => void;
  }) => Promise<void>,
) {
  const http: unknown[] = [];
  const frames: unknown[] = [];
  const closed: Promise<void>[] = [];
  let rejectUpgrade = false;
  const server = createServer((request, response) => {
    void readText(request).then((raw) => {
      http.push(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify(rawCompletion)}\n\n`);
    });
  });
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (socket) => {
    closed.push(
      new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
      }),
    );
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
      closed,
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

function cyclicRawInput(payload: unknown) {
  const request = payload as { input: Array<Record<string, unknown>> };
  const first = { ...request.input[0] };
  first.content = [first];
  return { ...request, input: [first] };
}

it("keeps raw custom ChatGPT host screening failures terminal without suppressing WS-to-SSE recovery", async () => {
  await withRawChatGptServer(async ({ baseUrl, http, frames, closed, rejectWebSocket }) => {
    const model = makeProviderModelFixture({
      provider: "custom-chatgpt",
      api: "openai-chatgpt-responses",
      id: "fixture-model",
      baseUrl,
    });
    const host = getAiTransportHost();
    expect(host.requiresManagedTransport(model, "fetch")).toBe(false);
    expect(
      host.plugin.resolveProviderStream({
        provider: model.provider,
        config: { plugins: { enabled: false } },
        context: { provider: model.provider, modelId: model.id, model },
      }),
    ).toBeUndefined();
    const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
      payload: JSON.parse(
        JSON.stringify(event.payload).replaceAll("private-marker", "redacted-marker"),
      ),
    }));
    installScreeningHook(policy);
    const invoke = () =>
      completeWithPreparedSimpleCompletionModel({
        model,
        auth: rawAuth,
        cfg: { plugins: { enabled: false } },
        context: policyContext,
      });
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(frames).toHaveLength(1);
    expect(JSON.stringify(frames[0])).toContain("redacted-marker");
    expect(JSON.stringify(frames[0])).not.toContain("private-marker");
    expect(http).toHaveLength(0);
    policy.mockImplementation(() => {
      throw new Error("429 rate limit: raw screening denied");
    });
    const denied = await invoke();
    expect(denied).toMatchObject({ stopReason: "error", errorCode: "model_request_policy_denied" });
    expect(classifyAssistantFailoverReason(denied)).toBeNull();
    policy.mockImplementation((event) => ({ payload: cyclicRawInput(event.payload) }));
    const run = vi.fn(invoke);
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
    expect(run).toHaveBeenCalledOnce();
    expect(fallback.result).toMatchObject({
      stopReason: "error",
      errorCode: "model_request_policy_denied",
    });
    expect(frames).toHaveLength(1);
    expect(http).toHaveLength(0);
    await Promise.all(closed);
    rejectWebSocket();
    const diagnosticFailure = await invoke();
    expect(diagnosticFailure).toMatchObject({
      stopReason: "error",
      errorCode: "model_request_policy_denied",
    });
    expect(http).toHaveLength(0);
    policy.mockImplementation((event) => ({ payload: event.payload }));
    expect(await invoke()).toMatchObject({ stopReason: "stop" });
    expect(http).toHaveLength(1);
    expect(frames).toHaveLength(1);
  });
});

it.each(["sse", "websocket-cached"] as const)(
  "guards raw ChatGPT %s serialization and releases any acquired socket",
  async (transport) => {
    await withRawChatGptServer(async ({ baseUrl, http, frames, closed }) => {
      const model = makeProviderModelFixture({
        provider: "custom-chatgpt",
        api: "openai-chatgpt-responses",
        id: "fixture-model",
        baseUrl,
      });
      const provider = getApiProvider("openai-chatgpt-responses");
      assert(provider);
      const sessionId = `screening-${transport}`;
      const scope = claimConversationProviderState(sessionId);
      const policy = vi.fn<PluginHookHandlerMap["before_model_request"]>((event) => ({
        payload: event.payload,
      }));
      installScreeningHook(policy);
      const invoke = () => {
        const options = createCompletionModelRequestOptions({
          model,
          context: policyContext,
          options: { apiKey: rawAuth.apiKey, transport, sessionId },
          hookContext: {},
        });
        const scopedOptions = { ...options, [PROVIDER_STATE_SCOPE]: scope };
        return provider.streamSimple(model, policyContext, scopedOptions).result();
      };
      try {
        expect(await invoke()).toMatchObject({ stopReason: "stop" });
        expect(http.length + frames.length).toBe(1);
        policy.mockImplementation((event) => ({ payload: cyclicRawInput(event.payload) }));
        const result = await invoke();
        expect(result).toMatchObject({
          stopReason: "error",
          errorCode: "model_request_policy_denied",
        });
        expect(classifyAssistantFailoverReason(result)).toBeNull();
        expect(http).toHaveLength(transport === "sse" ? 1 : 0);
        expect(frames).toHaveLength(transport === "sse" ? 0 : 1);
        await Promise.all(closed);
      } finally {
        cleanupSessionResources(sessionId);
      }
    });
  },
);
