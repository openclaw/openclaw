import crypto, { hash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { serialize } from "node:v8";
import { serializeModelRequestBody } from "@openclaw/ai/internal/shared";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { convertToLlm } from "../../../packages/agent-core/src/harness/messages.js";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import { configureAiTransportHost, getAiTransportHost } from "../../../packages/ai/src/host.js";
import {
  modelRequestBodyState,
  rejectedModelRequestError,
  prepareModelRequestBody,
  encodedModelRequestBodyStream,
  readSerializedModelRequestProperty,
} from "../../../packages/ai/src/transports/model-request-body.js";
import { createOpenAICompletionsTransportStreamFn } from "../../../packages/ai/src/transports/openai-completions-transport.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../packages/ai/src/transports/openai-responses-client.js";
import * as fx from "../../../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { registerSingleProviderPlugin } from "../../plugin-sdk/plugin-test-runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createColdCheckpointRequest } from "../sessions/compaction/checkpoint.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import {
  beginThinkingAttempt,
  clearProviderPromptState,
  getProviderPromptState,
  readSessionForkContext,
  markLastProviderPromptContextRejected,
  wrapStreamFnWithProviderPromptState,
  type ProviderPromptState,
} from "./provider-prompt-state.js";
import { handleEmbeddedAssistantFailure } from "./run/assistant-failure.js";
import { makeAssistantFailureInput } from "./run/assistant-failure.test-support.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./run/attempt.model-diagnostic-events.js";
import { applySessionForkRequest } from "./session-fork-request.js";

const originalHost = getAiTransportHost();
afterEach(() => {
  configureAiTransportHost(originalHost);
  resetDiagnosticEventsForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
  const digest = vi.fn();
  state.onRequestDigest = digest;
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
  expect(digest.mock.calls).toEqual([[]]);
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

it.each([
  ["clamped off", "openai-responses", "high", "off", "high", undefined],
  ["clamped off", "openai-completions", "high", "off", "high", undefined],
  ["mapped off", "openai-responses", "high", "off", "high", "max"],
  ["mapped off", "openai-completions", "high", "off", "high", "max"],
  ["web search", "openai-responses", "minimal", "low", "low", undefined],
  ["no tools", "openai-responses", "minimal", "low", "minimal", "low"],
  ["no scalar", "openai-completions", "high", "low", undefined, undefined],
  ["scalar", "openai-completions", "high", "low", "high", "low"],
  ["GLM 5.2", "openai-completions", "low", "high", "high", undefined],
  ["GLM 5.2", "openai-completions", "low", "max", "high", "max"],
] as const)(
  "checks the final reasoning retry for %s on %s from %s to %s",
  async (scenario, api, initial, retry, expected, changed) => {
    const runId = crypto.randomUUID();
    const glm = scenario === "GLM 5.2";
    const model = fx.createModel<typeof api>({
      id: glm ? "glm-5.2" : "effort-fixture",
      provider: glm ? "zai" : "fixture",
      api,
      baseUrl: "https://provider.invalid/v1",
      reasoning: true,
      ...(retry === "off"
        ? {
            thinkingLevelMap: {
              off: "max",
              minimal: null,
              low: null,
              medium: null,
              high: "high",
              max: scenario === "mapped off" ? "max" : null,
            },
          }
        : {}),
      compat: { supportsReasoningEffort: scenario !== "no scalar" },
    });
    const provider = glm
      ? await registerSingleProviderPlugin(
          (
            await loadBundledPluginFacade<{
              default: Parameters<typeof registerSingleProviderPlugin>[0];
            }>({ pluginId: "zai", artifactBasename: "index.js" })
          ).default,
        )
      : undefined;
    const message =
      retry === "off"
        ? "Think value is not supported"
        : "Unsupported reasoning_effort. Supported values are: " + retry + ".";
    const wire: Record<string, unknown>[] = [];
    const send = vi.fn<typeof fetch>(async (_, init) => {
      wire.push(await fx.requestBody(init));
      return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
    });
    configureAiTransportHost({ ...originalHost, buildModelFetch: () => send });
    const streamFn =
      api === "openai-responses"
        ? createOpenAIResponsesTransportStreamFn()
        : createOpenAICompletionsTransportStreamFn();
    const state = getProviderPromptState(runId);
    const transformPayload = vi.fn(async (body: unknown) => body);
    const context = fx.createContext("fixture", {
      tools:
        scenario === "web search"
          ? [{ name: "web_search", description: "search", parameters: Type.Object({}) }]
          : [],
    });
    const account = new Set<ThinkLevel>([initial]);
    const attempt = async (thinkLevel: typeof initial | typeof retry, route = account) => {
      beginThinkingAttempt(runId, route, thinkLevel);
      const wrapped = wrapStreamFnWithProviderPromptState({
        state,
        streamFn:
          provider?.wrapStreamFn?.({
            provider: model.provider,
            modelId: model.id,
            sourceApi: api,
            model,
            streamFn,
            thinkingLevel: thinkLevel,
          }) ?? streamFn,
        transformPayload,
        effectiveContextTokenBudget: 128_000,
      });
      const stream = await wrapped(model, context, {
        apiKey: "synthetic",
        transport: "sse",
        reasoning: resolveAgentReasoningOption(model, thinkLevel),
      });
      const terminals: string[] = [];
      for await (const event of stream) {
        if (event.type === "error" || event.type === "done") {
          terminals.push(event.type);
        }
      }
      expect(terminals).toEqual(["error"]);
      return stream.result();
    };
    const effort = (level: string) =>
      api === "openai-responses" ? { reasoning: { effort: level } } : { reasoning_effort: level };
    try {
      const first = await attempt(initial);
      expect(first.errorMessage).toContain(message);
      if (expected === undefined) {
        expect(wire[0]).not.toHaveProperty("reasoning_effort");
      } else {
        expect(wire[0]).toMatchObject(effort(expected));
      }
      const reject = async () => {
        const input = makeAssistantFailureInput(first, { profileId: "first" });
        input.runInput.runParams.runId = runId;
        input.runtime.effectiveModel = model;
        input.runtime.attemptedThinking = account;
        input.runtime.thinkLevel = initial;
        input.runtime.canRetryThinkingLevel = (level) => level === retry;
        expect(await handleEmbeddedAssistantFailure(input)).toMatchObject({
          action: "retry",
          thinkLevel: retry,
        });
      };
      await reject();
      const second = await attempt(retry);
      expect(transformPayload).toHaveBeenCalledTimes(2);
      if (changed) {
        expect(send).toHaveBeenCalledTimes(2);
        expect(wire[1]).toMatchObject(effort(changed));
        return;
      }
      expect(second.errorMessage).toBe(first.errorMessage);
      expect(second.errorType).toBe(first.errorType);
      expect(second.errorCode).toBe(first.errorCode);
      expect(send).toHaveBeenCalledOnce();
      expect(
        readSessionForkContext({ modelId: model.id, model, runId }).preparedRequest,
      ).toBeUndefined();
      await attempt(initial);
      await reject();
      await attempt(retry, new Set());
      expect(send).toHaveBeenCalledTimes(3);
      expect(wire[2]).toEqual(wire[0]);
    } finally {
      clearProviderPromptState(runId);
    }
  },
);

it.each([
  ["openai-responses", true],
  ["openai-responses", false],
  ["openai-completions", true],
  ["openai-completions", false],
] as const)(
  "matches a cold summary on the responding API with %s configured (hook=%s)",
  async (api, withHook) => {
    const model = fx.createModel({ api, reasoning: true });
    const message = "Unsupported reasoning effort";
    const send = vi.fn<typeof fetch>(async () =>
      Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 }),
    );
    configureAiTransportHost({ ...originalHost, buildModelFetch: () => send });
    const rejectedRequests = new Map<string, Error>();
    const transformPayload = vi.fn(async (body: unknown) =>
      Object.assign({}, body, { reasoning: { effort: "low" } }),
    );
    const streamFn =
      api === "openai-completions"
        ? createOpenAICompletionsTransportStreamFn()
        : createOpenAIResponsesTransportStreamFn();
    const cold = (reasoning: "minimal" | "low") =>
      createColdCheckpointRequest({
        rejectedRequests,
        pathEntries: [],
        model,
        tools: [
          {
            name: withHook ? "lookup" : "web_search",
            description: "lookup",
            parameters: Type.Object({}),
          },
        ],
        streamFn: withHook
          ? wrapStreamFnWithProviderPromptState({
              streamFn,
              state: {},
              transformPayload,
              effectiveContextTokenBudget: 128_000,
            })
          : streamFn,
        convertToLlm,
        options: { apiKey: "synthetic", transport: "sse", reasoning },
        systemPrompt: "fixture",
        promptTokens: 2048,
      });
    const { signal } = new AbortController();
    const first = await cold("minimal")("summarize", signal);
    expect(first.errorMessage).toContain(message);
    expect(first.api).toBe("openai-responses");
    expect(first.requestKey).toMatch(/^openai-responses\/[a-f0-9]{64}$/u);
    expect(first.errorBody).toContain(message);
    rejectedRequests.set(first.requestKey!, rejectedModelRequestError(first.errorMessage!, first));
    const retry = cold("low");
    expect(await retry("summarize", signal)).toMatchObject({
      errorMessage: first.errorMessage,
      errorBody: first.errorBody,
      errorCode: first.errorCode,
      errorType: first.errorType,
    });
    expect(send).toHaveBeenCalledOnce();
    await retry("summarize in detail", signal);
    expect(send).toHaveBeenCalledTimes(2);
    expect(transformPayload).toHaveBeenCalledTimes(withHook ? 3 : 0);
    const cancelled = await retry("summarize", AbortSignal.abort());
    expect(cancelled.stopReason).toBe("aborted");
    expect(cancelled.requestKey).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  },
);

it("shrinks a summary another account already refused as too long without sending it again", async () => {
  const model = fx.createModel();
  const message = "Your input exceeds the context window of this model.";
  const sizes: number[] = [];
  const send = vi.fn<typeof fetch>(async (_, init) => {
    sizes.push(JSON.stringify(await fx.requestBody(init)).length);
    return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
  });
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => send });
  const rejectedRequests = new Map<string, Error>();
  const cold = () =>
    createColdCheckpointRequest({
      rejectedRequests,
      pathEntries: [
        {
          type: "message",
          id: "e0",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: "detail ".repeat(4_000), timestamp: 1 },
        },
      ],
      model,
      streamFn: createOpenAIResponsesTransportStreamFn(),
      convertToLlm,
      options: { apiKey: "synthetic", transport: "sse" },
      systemPrompt: "fixture",
      promptTokens: 100_000,
    });
  const { signal } = new AbortController();
  const first = await cold()("summarize", signal);
  expect(first).toMatchObject({ errorMessage: expect.stringContaining(message), tooLong: "retry" });
  rejectedRequests.set(first.requestKey!, rejectedModelRequestError(first.errorMessage!, first));

  const nextAccount = cold();
  expect(await nextAccount("summarize", signal)).toMatchObject({ tooLong: "retry" });
  expect(send).toHaveBeenCalledOnce();
  await nextAccount("summarize", signal);
  expect(send).toHaveBeenCalledTimes(2);
  expect(sizes[1]).toBeLessThan(sizes[0]!);
});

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
