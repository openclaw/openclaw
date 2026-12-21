import crypto, { hash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { serialize } from "node:v8";
import { serializeModelRequestBody } from "@openclaw/ai/internal/shared";
import type { AssistantMessage, Context, StreamFn } from "@openclaw/llm-core";
import { Type } from "typebox";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../../../packages/ai/src/host.js";
import {
  anthropicEvents,
  createAnthropicResponse,
} from "../../../packages/ai/src/provider-transport-parity.test-support.js";
import {
  modelRequestBodyState,
  prepareModelRequestBody,
  encodedModelRequestBodyStream,
  readSerializedModelRequestProperty,
} from "../../../packages/ai/src/transports/model-request-body.js";
import { createOpenAICompletionsTransportStreamFn } from "../../../packages/ai/src/transports/openai-completions-transport.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../packages/ai/src/transports/openai-responses-client.js";
import * as fx from "../../../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { createMediaAssistantTextCoercer } from "../../media-understanding/assistant-text.js";
import type { PluginHookBeforeModelRequestEvent } from "../../plugins/hook-model.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook, createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import {
  resolveBundledPluginPublicModulePath,
  resolveRelativeBundledPluginPublicModuleId,
} from "../../test-utils/bundled-plugin-public-surface.js";
import { runWithImageModelFallback } from "../model-fallback-image.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import * as pdfNative from "../tools/pdf-native-providers.js";
import { createCompletionModelRequestOptions } from "./model-request-hook.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import {
  clearProviderPromptState,
  getProviderPromptState,
  readSessionForkContext,
  markLastProviderPromptContextRejected,
  wrapStreamFnWithProviderPromptState,
  type ProviderPromptState,
} from "./provider-prompt-state.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./run/attempt.model-diagnostic-events.js";
import { applySessionForkRequest } from "./session-fork-request.js";

const originalHost = getAiTransportHost();
afterEach(() => {
  configureAiTransportHost(originalHost);
  resetDiagnosticEventsForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("shares return-preserving request policy state through the transport SDK", async () => {
  const { getModelRequestPolicyGuard, inheritModelRequestBodyState } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/provider-transport-runtime")
  >("openclaw/plugin-sdk/provider-transport-runtime");
  const source = {};
  const state = modelRequestBodyState(source);
  const guard = <T>(prepare: () => T): T => prepare();
  state.runPolicyValidation = guard;
  const target = { temperature: 0.2 };
  const inherited = inheritModelRequestBodyState(source, target);
  expectTypeOf(inherited).toEqualTypeOf<typeof target>();
  expect(inherited).toBe(target);
  expect(modelRequestBodyState(inherited)).toBe(state);
  expect(getModelRequestPolicyGuard(inherited)).toBe(guard);
  const value = { body: new Uint8Array([1, 2, 3]) };
  const prepare = vi.fn(() => value);
  const prepared = getModelRequestPolicyGuard(inherited)?.(prepare);
  expectTypeOf(prepared).toEqualTypeOf<typeof value | undefined>();
  expect(prepared).toBe(value);
  expect(prepare).toHaveBeenCalledOnce();
  const replacement = <T>(work: () => T): T => work();
  state.runPolicyValidation = replacement;
  expect(getModelRequestPolicyGuard(inherited)).toBe(replacement);
});

it("keeps policy lookup read-only and respects destination-owned state", async () => {
  const { getModelRequestPolicyGuard, inheritModelRequestBodyState } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/provider-transport-runtime")
  >("openclaw/plugin-sdk/provider-transport-runtime");
  const absent = {};
  expect(getModelRequestPolicyGuard(undefined)).toBeUndefined();
  expect(getModelRequestPolicyGuard(absent)).toBeUndefined();
  expect(Reflect.ownKeys(absent)).toEqual([]);
  expect(inheritModelRequestBodyState(undefined, absent)).toBe(absent);
  expect(getModelRequestPolicyGuard(absent)).toBeUndefined();

  const source = {};
  modelRequestBodyState(source).runPolicyValidation = (prepare) => prepare();
  const target = {};
  const targetState = modelRequestBodyState(target);
  const targetGuard = <T>(prepare: () => T): T => prepare();
  targetState.runPolicyValidation = targetGuard;
  inheritModelRequestBodyState(source, target);
  expect(modelRequestBodyState(target)).toBe(targetState);
  expect(getModelRequestPolicyGuard(target)).toBe(targetGuard);

  const emptyTarget = {};
  const emptyState = modelRequestBodyState(emptyTarget);
  inheritModelRequestBodyState(source, emptyTarget);
  expect(modelRequestBodyState(emptyTarget)).toBe(emptyState);
  expect(getModelRequestPolicyGuard(emptyTarget)).toBeUndefined();
});

it("keeps Vertex screening failures terminal through the public runtime", async () => {
  const publicSurface = { pluginId: "anthropic-vertex", artifactBasename: "api.js" };
  const publicModulePath = resolveBundledPluginPublicModulePath(publicSurface);
  const publicModuleId = resolveRelativeBundledPluginPublicModuleId({
    ...publicSurface,
    fromModuleUrl: import.meta.url,
  });
  const googleAuthId = createRequire(publicModulePath).resolve("google-auth-library");
  vi.doMock(googleAuthId, async () => ({
    ...(await vi.importActual<Record<string, unknown>>(googleAuthId)),
    GoogleAuth: class {
      async getClient() {
        return {
          projectId: "vertex-project",
          getRequestHeaders: async () =>
            new Headers({
              authorization: "Bearer synthetic-vertex-token",
              "content-type": "application/x-google-auth-default",
            }),
        };
      }
    },
  }));
  const requests: Request[] = [];
  const fetchFixture = vi.fn<typeof fetch>(async (input, init) => {
    requests.push(new Request(input, init));
    return createAnthropicResponse(anthropicEvents);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const nativeFallback = vi
    .spyOn(pdfNative, "anthropicAnalyzePdf")
    .mockResolvedValue("must not be sent");
  let mode: "normal" | "stateful serialization" | "denial" | "cyclic metadata" = "normal";
  let serializations = 0;
  const policy = vi.fn((event: PluginHookBeforeModelRequestEvent) => {
    if (mode === "denial") {
      throw new Error("Vertex screening policy denied");
    }
    if (mode === "cyclic metadata" || mode === "stateful serialization") {
      if (typeof event.payload !== "object" || event.payload === null) {
        throw new Error("expected Vertex request object");
      }
      Reflect.set(
        event.payload,
        "metadata",
        mode === "cyclic metadata"
          ? { child: event.payload }
          : {
              toJSON() {
                serializations++;
                if (serializations > 1) {
                  throw new Error("Vertex metadata must only be serialized once");
                }
                return { user_id: "vertex-policy-test" };
              },
            },
      );
      return { payload: event.payload };
    }
    return undefined;
  });
  const registry = createMockPluginRegistry([]);
  addTestHook({
    registry,
    pluginId: "test-plugin",
    hookName: "before_model_request",
    handler: policy,
  });
  initializeGlobalHookRunner(registry);
  try {
    const vertex = await vi.importActual<{
      createAnthropicVertexStreamFnForModel: (
        model: { baseUrl?: string },
        env?: NodeJS.ProcessEnv,
      ) => StreamFn;
    }>(publicModuleId);
    const model = makeProviderModelFixture<"anthropic-messages">({
      id: "claude-sonnet-4-6",
      provider: "anthropic-vertex",
      api: "anthropic-messages",
      baseUrl: "https://vertex.example.test",
    });
    const context: Context = {
      messages: [{ role: "user", content: "Inspect synthetic PDF content.", timestamp: 0 }],
    };
    const vertexStream = vertex.createAnthropicVertexStreamFnForModel(model, {
      GOOGLE_CLOUD_PROJECT: "vertex-project",
      CLOUD_ML_REGION: "us-east5",
    });
    const completions: AssistantMessage[] = [];
    const coerce = createMediaAssistantTextCoercer("PDF");
    const run = vi.fn(async (provider: string, modelId: string) => {
      if (provider === "anthropic") {
        return pdfNative.anthropicAnalyzePdf({
          apiKey: "synthetic-native-key",
          modelId,
          prompt: "Inspect synthetic PDF content.",
          pdfs: [{ base64: "JVBERi0=" }],
          baseUrl: "https://native.example.test",
        });
      }
      const options = createCompletionModelRequestOptions({
        model,
        context,
        options: { maxTokens: 1024 },
        hookContext: { agentId: "vertex-policy-test", trigger: "plugin-completion" },
      });
      const message = await (await vertexStream(model, context, options)).result();
      completions.push(message);
      return coerce({ message, provider, model: modelId });
    });
    const execute = () =>
      runWithImageModelFallback({
        cfg: {
          agents: {
            defaults: {
              imageModel: {
                primary: "anthropic-vertex/claude-sonnet-4-6",
                fallbacks: ["anthropic/native-fallback"],
              },
            },
          },
        },
        manifestPlugins: createEmptyPluginMetadataSnapshot(),
        run,
      });
    for (const success of ["normal", "stateful serialization"] as const) {
      mode = success;
      requests.length = 0;
      completions.length = 0;
      fetchFixture.mockClear();
      nativeFallback.mockClear();
      policy.mockClear();
      run.mockClear();
      serializations = 0;
      const normal = await execute();
      expect(completions[0], completions[0]?.errorMessage).toMatchObject({ stopReason: "stop" });
      expect(normal.result).toBe("Hello world");
      expect(requests).toHaveLength(1);
      const request = requests[0] ?? expect.fail("expected a real Vertex SDK request");
      expect(request.url).toContain(
        "/projects/vertex-project/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-6:streamRawPredict",
      );
      expect(request.headers.get("authorization")).toBe("Bearer synthetic-vertex-token");
      expect(request.headers.get("content-type")).toBe("application/json");
      const body: unknown = await request.json();
      expect(body).toHaveProperty("anthropic_version", "vertex-2023-10-16");
      expect(body).not.toHaveProperty("model");
      if (success === "stateful serialization") {
        expect(body).toHaveProperty("metadata", { user_id: "vertex-policy-test" });
        expect(serializations).toBe(1);
      }
      expect(policy).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
      expect(nativeFallback).not.toHaveBeenCalled();
    }

    for (const failure of ["denial", "cyclic metadata"] as const) {
      mode = failure;
      requests.length = 0;
      completions.length = 0;
      fetchFixture.mockClear();
      nativeFallback.mockClear();
      policy.mockClear();
      run.mockClear();
      await expect(execute()).rejects.toThrow(
        failure === "denial" ? "Vertex screening policy denied" : /circular/i,
      );
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({
        stopReason: "error",
        errorCode: "model_request_policy_denied",
      });
      expect(policy).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
      expect(fetchFixture).not.toHaveBeenCalled();
      expect(nativeFallback).not.toHaveBeenCalled();
    }
  } finally {
    resetGlobalHookRunner();
    vi.doUnmock(googleAuthId);
    vi.unstubAllGlobals();
  }
});

it.each([undefined, 2])(
  "reads a root request field without reparsing the entire payload (space=%s)",
  (space) => {
    const wire = JSON.stringify(
      {
        input: [{ service_tier: "nested", content: 'quoted " text, [brackets] and 🦊' }],
        service_tier: "fast",
      },
      null,
      space,
    );
    const parse = vi.spyOn(JSON, "parse");
    expect(readSerializedModelRequestProperty(wire, "service_tier")).toBe("fast");
    expect(parse).not.toHaveBeenCalledWith(wire);
    expect(
      readSerializedModelRequestProperty(
        JSON.stringify({ input: [{ service_tier: "nested" }] }),
        "service_tier",
      ),
    ).toBeUndefined();
  },
);

it.each([
  '{"service_tier":"ultrafast","service_tier":"default"}',
  '{"service_tier":"ultrafast","service_\\u0074ier":"default"}',
])("reads the effective value of repeated root fields: %s", (wire) => {
  expect(readSerializedModelRequestProperty(wire, "service_tier")).toBe("default");
});

it.each(['{"input":[{"content":"unterminated}', '{"service_tier":"unterminated}'])(
  "rejects unterminated encoded strings: %s",
  (wire) => {
    expect(() => readSerializedModelRequestProperty(wire, "service_tier")).toThrow(SyntaxError);
  },
);

it.each([0, 2])("rejects an encoder that applies its finalizer %i times", async (count) => {
  const options = {};
  const finalize = vi.fn((payload: unknown) => payload);
  const onBytes = vi.fn();
  const state = modelRequestBodyState(options);
  state.onBytes = onBytes;
  state.encode = async (payload, finalizer) => {
    for (let i = 0; i < count; i++) {
      try {
        finalizer?.(payload);
      } catch {}
    }
    return serializeModelRequestBody(payload);
  };
  await expect(
    prepareModelRequestBody(options, finalize)({ input: "synthetic" }),
  ).rejects.toThrow();
  expect(finalize).toHaveBeenCalledTimes(count === 0 ? 0 : 1);
  expect(onBytes).not.toHaveBeenCalled();
});

it.each(["standard", "custom bytes", "embedded"])(
  "selects serialized metadata without redundant decoding (%s)",
  async (encoder) => {
    const options = {};
    if (encoder === "custom bytes") {
      modelRequestBodyState(options).encode = async (payload) => serializeModelRequestBody(payload);
    } else if (encoder === "embedded") {
      modelRequestBodyState(options).encode = async (payload) => {
        const prepared = prepareProviderPrompt({ payload, encode: true });
        if (!prepared.encoded) {
          throw new Error("Missing encoded fixture body");
        }
        return prepared.encoded;
      };
    }
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const encoded = await prepareModelRequestBody(
      options,
      undefined,
      "service_tier",
    )({
      input: "synthetic prompt",
      service_tier: "fast",
      stream: true,
    });
    expect(encoded.serializedValue).toBe("fast");
    expect(decode).toHaveBeenCalledTimes(encoder === "custom bytes" ? 1 : 0);
    expect(JSON.parse(Buffer.from(encoded.body).toString("utf8"))).toEqual({
      input: "synthetic prompt",
      service_tier: "fast",
      stream: true,
    });
  },
);

it("derives embedded tier metadata and telemetry from serialized fields", () => {
  const prepared = prepareProviderPrompt({
    payload: {
      service_tier: "ultrafast",
      toJSON: () => ({ service_tier: "default", stream: true }),
    },
    encode: true,
  });
  expect(prepared.encoded?.serializedFields).toEqual({ service_tier: "default" });
  expect(prepared.wire?.serviceTier).toBe("default");
});

it.each([undefined, Object.freeze({ failure: "synthetic-finalizer" })])(
  "rejects an encoder swallowing finalizer failure %s",
  async (reason) => {
    const options = {};
    const onBytes = vi.fn();
    const state = modelRequestBodyState(options);
    state.onBytes = onBytes;
    state.encode = async (payload, finalizer) => {
      try {
        finalizer?.(payload);
      } catch {}
      return serializeModelRequestBody(payload);
    };
    await expect(
      prepareModelRequestBody(options, () => {
        // oxlint-disable-next-line typescript/only-throw-error -- Verify raw non-Error failure identity.
        throw reason;
      })({}),
    ).rejects.toBe(reason);
    expect(onBytes).not.toHaveBeenCalled();
  },
);

it.each([undefined, null, false, 0])(
  "preserves a finalizer's raw rejected reason %s",
  async (reason) => {
    const options = {};
    const onBytes = vi.fn();
    modelRequestBodyState(options).onBytes = onBytes;
    await expect(
      prepareModelRequestBody(options, () => {
        // oxlint-disable-next-line typescript/only-throw-error -- Verify raw falsey failure identity.
        throw reason;
      })({}),
    ).rejects.toBe(reason);
    expect(onBytes).not.toHaveBeenCalled();
  },
);

it("preserves the pre-policy tier retry for live forks", async () => {
  const model = fx.createModel();
  const runId = crypto.randomUUID();
  const wire: Record<string, unknown>[] = [];
  const send = vi.fn<typeof fetch>(async (_, init) => {
    wire.push(await fx.requestBody(init));
    const error = {
      type: "invalid_request_error",
      code: null,
      param: "service_tier",
      message: "Invalid service_tier argument",
    };
    if (wire.length === 1) {
      return Response.json({ error }, { status: 400 });
    }
    if (wire.length === 2) {
      return fx.sseResponse([{ type: "response.failed", response: { error, output: [] } }]);
    }
    return fx.sseResponse([fx.completedResponse("resp_ok")]);
  });
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => send });
  const parent = {
    model: model.id,
    stream: true,
    input: [fx.inputMessage("parent")],
    instructions: "prepared",
    service_tier: "ultrafast",
  };
  const intermediate = { ...parent, service_tier: "priority" };
  const retry = { ...parent, service_tier: "default" };
  const onPayload = vi.fn(() => structuredClone(parent));
  const before: unknown[] = [];
  try {
    const wrapped = wrapStreamFnWithProviderPromptState({
      state: getProviderPromptState(runId),
      effectiveContextTokenBudget: 128000,
      streamFn: createOpenAIResponsesTransportStreamFn(),
      transformPayload: async (body) => {
        before.push(structuredClone(body));
        return Object.assign({}, body, { instructions: "wire" });
      },
    });
    const options = { apiKey: "synthetic", transport: "sse" as const, onPayload };
    const stream = await wrapped(model, fx.createContext("raw"), options);
    expect((await stream.result()).stopReason).toBe("stop");
    expect(onPayload).toHaveBeenCalledTimes(1);
    expect(before).toEqual([parent, intermediate, retry]);
    expect(wire).toEqual(
      [parent, intermediate, retry].map((body) =>
        Object.assign({}, body, { instructions: "wire" }),
      ),
    );
    const saved = readSessionForkContext({ modelId: model.id, model, runId }).preparedRequest?.body;
    const child = { input: [...parent.input, fx.inputMessage("follow up")] };
    applySessionForkRequest(
      child,
      { preparedRequest: saved, ownOutputLimit: false },
      { api: model.api, allowedTools: [] },
    );
    expect(child).toEqual({ ...retry, input: [...retry.input, fx.inputMessage("follow up")] });
    expect(saved).toEqual(retry);
  } finally {
    clearProviderPromptState(runId);
  }
});

it("encodes the final large provider body off-thread and shares its exact bytes with diagnostics and retry admission", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "fixture-model",
    provider: "openai",
    api: "openai-completions",
    baseUrl: "https://provider.invalid/v1",
  });
  const allowedTools = ["exec", "wait"].map((name) => ({
    type: "function",
    function: { name, parameters: { type: "object", properties: {} } },
  }));
  const messages = [{ role: "user", content: '" \\ \n 🦞\ud800' }];
  const parameters = {
    model: model.id,
    prompt_cache_key: "private-affinity",
    previous_response_id: "private-response",
    stream: true,
  };
  const replacement = {
    ...parameters,
    messages,
    tools: [...allowedTools, { type: "function", function: { name: "hidden" } }],
  };
  const expectedPayload = { ...replacement, tools: allowedTools };
  const padding = 600 * 1_024 - Buffer.byteLength(JSON.stringify(expectedPayload));
  messages[0]!.content += "x".repeat(padding);
  const expectedWire = JSON.stringify(expectedPayload);
  expect(Buffer.byteLength(expectedWire)).toBe(614_400);
  const sse =
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  let wire: string | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    wire = await new Request(input, init).text();
    return new Response(sse, {
      headers: {
        "content-type": "text/event-stream",
        "openai-processing-ms": "12.5",
        "openai-model": "private-model",
        "openai-organization": "private-account",
        "x-openai-route": "private-route",
        "x-openai-region": "private-region",
        "x-request-id": "private-request",
        "set-cookie": "private-cookie",
      },
    });
  });
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => fetchMock });
  const state: ProviderPromptState = {};
  const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAICompletionsTransportStreamFn(),
      state,
      effectiveContextTokenBudget: 128_000,
    }),
    {
      runId: "encoded-body-fixture",
      provider: model.provider,
      model: model.id,
      api: model.api,
      trace: createDiagnosticTraceContext({}),
      nextCallId: () => "encoded-body-call",
      suppressPluginHooks: true,
    },
  );
  const context = {
    messages: [{ role: "user" as const, content: "replaced by the payload hook", timestamp: 0 }],
    tools: ["exec", "wait"].map((name) => ({
      name,
      description: name,
      parameters: Type.Object({}),
    })),
  };
  const options = {
    apiKey: "synthetic-fixture-key",
    openclawCodeModeToolSurface: true,
    onPayload: () => replacement,
  };
  const completed = createDeferred<DiagnosticEventPayload>();
  const unsubscribe = onInternalDiagnosticEvent((event) => {
    if (event.type === "model.call.completed" && event.runId === "encoded-body-fixture") {
      completed.resolve(event);
    }
  });
  const stringify = JSON.stringify;
  let mainThreadPayloadSerializations = 0;
  vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
    if (value === replacement) {
      mainThreadPayloadSerializations++;
    }
    return stringify(value, replacer, space);
  });
  try {
    const stream = await wrapped(model, context, options);
    for await (const event of stream) {
      void event;
    }
    expect((await stream.result()).stopReason).toBe("stop");
    expect(wire).toBe(expectedWire);
    expect(mainThreadPayloadSerializations).toBe(0);
    expect(JSON.stringify(state)).not.toContain("private-");
    expect(await completed.promise).toMatchObject({ requestPayloadBytes: 614_400 });

    markLastProviderPromptContextRejected(state);
    const retry = await wrapped(model, context, options);
    expect(await retry.result()).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("byte-identical provider payload"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

it("reuses the owned encoding for native Fetch replay without another body copy", async () => {
  const payload = { stream: true, input: ["Synthetic 🦞"] };
  const encoded = serializeModelRequestBody(payload);
  const options = {};
  const encode = vi.fn(async () => encoded);
  const onBytes = vi.fn();
  Object.assign(modelRequestBodyState(options), { encode, onBytes });
  const prepared = await prepareModelRequestBody(options)(payload);
  expect(prepared.body).toBe(encoded.body);
  expect(encodedModelRequestBodyStream(prepared.body)).toBe(true);
  expect(onBytes).toHaveBeenCalledWith(encoded.body.byteLength);
  payload.input[0] = "changed after encoding";
  const first = new Request("https://provider.invalid", { method: "POST", ...prepared });
  const consumed = new Uint8Array(await first.arrayBuffer());
  expect(new TextDecoder().decode(consumed)).toBe('{"stream":true,"input":["Synthetic 🦞"]}');
  consumed.fill(0);
  const replay = new Request("https://provider.invalid", { method: "POST", ...prepared });
  expect(await replay.text()).toBe('{"stream":true,"input":["Synthetic 🦞"]}');
  expect(encode).toHaveBeenCalledTimes(1);
});

it("observes serialized values without letting the observer change request bytes or stream behavior", () => {
  const toJSON = vi.fn(() => ({ stream: true, input: ["fixture"], omitted: undefined }));
  const observer = vi.fn((value: unknown) => {
    expect(value).toEqual({ stream: true, input: ["fixture"] });
    if (typeof value !== "object" || value === null) {
      throw new Error("Expected the serialized request object");
    }
    Object.assign(value, { stream: false, input: ["changed"] });
  });
  const encoded = serializeModelRequestBody({ toJSON }, observer);
  expect(observer).toHaveBeenCalledTimes(1);
  expect(toJSON).toHaveBeenCalledTimes(1);
  expect(new TextDecoder().decode(encoded.body)).toBe('{"stream":true,"input":["fixture"]}');
  expect(encoded.stream).toBe(true);
});

it.each([
  [undefined, "", false],
  [null, "null", false],
  [[{ stream: true }], '[{"stream":true}]', false],
  [
    { input: ['"\\', { nested: [false, null, 123] }], stream: true },
    '{"input":["\\\"\\\\",{"nested":[false,null,123]}],"stream":true}',
    true,
  ],
  [
    { 'quoted"key': { stream: true }, stream: "true" },
    '{"quoted\\\"key":{"stream":true},"stream":"true"}',
    false,
  ],
])("preserves wire bytes and top-level stream for %j", (payload, wire, stream) => {
  const encoded = serializeModelRequestBody(payload);
  expect(new TextDecoder().decode(encoded.body)).toBe(wire);
  expect(encoded.stream).toBe(stream);
});

it("fingerprints serialized prompt segments with bounded, content-free history metadata", () => {
  const message = {
    role: "user",
    content: 'private history content " \\ \\\" 🦞\ud800',
    'private-"\\key': { nested: [false, null, [123, "[,]:{}"]] },
    ...Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`private-${index}`, index])),
  };
  const input = Array.from({ length: 514 }, () => message);
  let serializations = 0;
  const payload = {
    instructions: {
      toJSON() {
        serializations += 1;
        return "private instructions";
      },
    },
    tools: [{ type: "function", name: "private_tool_name" }],
    input,
    private_parameter_name: "private parameter value",
    omitted: undefined,
  };
  const first = prepareProviderPrompt({ payload, encode: true });
  expect(serializations).toBe(1);
  expect(first.cachePrefix).toEqual({
    system: hash("sha256", '{"instructions":"private instructions"}'),
    tools: hash("sha256", '{"tools":[{"type":"function","name":"private_tool_name"}]}'),
    messageDigests: hash("sha256", JSON.stringify(message), "latin1").repeat(512),
    messageFields: Array.from({ length: 32 }, () => ({
      role: hash("sha256", '"user"'),
      content: hash("sha256", JSON.stringify(message.content)),
      other: expect.stringMatching(/^[a-f0-9]{64}$/),
    })),
    messageField: "input",
    messageCount: 514,
    tail: hash("sha256", JSON.stringify([message, message])),
    parameters: {
      digest: hash("sha256", '{"private_parameter_name":"private parameter value"}', "latin1"),
      fields: { other: expect.stringMatching(/^[a-f0-9]{64}$/) },
    },
    continuation: false,
  });
  expect(JSON.stringify(first.cachePrefix)).not.toContain("private");
  expect(serialize(first.cachePrefix).byteLength).toBeLessThan(32 * 1024);

  input[513] = { ...message, content: "changed private history" };
  const changed = prepareProviderPrompt({ payload, encode: true });
  expect(changed.cachePrefix?.messageDigests).toEqual(first.cachePrefix?.messageDigests);
  expect(changed.cachePrefix?.tail).not.toBe(first.cachePrefix?.tail);
  expect(prepareProviderPrompt({ payload: {}, encode: false }).cachePrefix).toBeUndefined();
});

it("hashes prompt prefixes without assembling copies of their serialized fields", () => {
  const payload = {
    system: "synthetic system 🦞".repeat(4_000),
    tools: [{ name: "synthetic_tool", description: "synthetic tool ".repeat(8_000) }],
    instructions: "synthetic instructions ".repeat(4_000),
    input: [],
  };
  const system = JSON.stringify({ instructions: payload.instructions, system: payload.system });
  const tools = JSON.stringify({ tools: payload.tools });
  const expected = { system: hash("sha256", system), tools: hash("sha256", tools) };
  const spy = vi.spyOn(crypto, "hash").mockClear();
  syncBuiltinESMExports();
  try {
    const result = prepareProviderPrompt({ payload, encode: true });
    expect(result.cachePrefix).toMatchObject(expected);
    expect(new TextDecoder().decode(result.encoded!.body)).toBe(JSON.stringify(payload));
    expect(spy.mock.calls.some(([, data]) => data === system || data === tools)).toBe(false);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
});
