import type { Context, Model } from "@openclaw/llm-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
} from "../../../../src/shared/immutable-data.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { responsesPromptObserver, type ResponsesPromptObservation } from "../internal/openai.js";
import {
  closeOpenAICodexWebSocketSessions,
  resetOpenAICodexWebSocketStateForTest,
  streamOpenAICodexResponses,
  streamSimpleOpenAICodexResponses,
} from "../providers/openai-chatgpt-responses.js";
import {
  createJwt,
  emitWebSocket,
  installWebSocket,
} from "../providers/openai-chatgpt-responses.test-helpers.js";
import { cleanupSessionResources } from "../session-resources.js";
import {
  prepareSystemPrompt,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
} from "../utils/system-prompt-cache-boundary.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";

const sdkState = vi.hoisted(() => ({
  outcomes: [] as Array<Error | SdkResponse>,
  order: [] as string[],
  requests: [] as Array<Record<string, unknown>>,
}));

vi.mock("openai", async () => {
  const { createResponsesSdkMock } = await import("./openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(sdkState, {
    unexpectedRequest: "stop after request",
    onCreate: (client) => {
      sdkState.order.push(`${client}.create`);
    },
  });
});

import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "./openai-responses-client.js";
import { collectEventTypes } from "./openai-stream-cases.test-support.js";

const initialHost = getAiTransportHost();
const { SDK_REASONING_CIPHERTEXT: reasoningCiphertext } = fixtures;
const requestInput = (index: number) => JSON.stringify(sdkState.requests[index]?.input);
const nativeModel = () =>
  fixtures.createModel({
    api: "openai-chatgpt-responses",
    baseUrl: "https://chatgpt.test/backend-api",
  });
const identity = { sessionId: "observer-session" };
const sdkOptions = { apiKey: "test-key", ...identity };
function priorTurnCase() {
  const model = fixtures.createModel();
  return { model, context: fixtures.createPriorTurnContext(model, identity) };
}
const runManaged = (
  model: Model,
  context: Context,
  options: Record<string, unknown>,
  azure = false,
) =>
  (azure
    ? createAzureOpenAIResponsesTransportStreamFn()
    : createOpenAIResponsesTransportStreamFn())(model, context, options as never);
const managedResult = async (
  model: Model,
  context: Context,
  options: Record<string, unknown>,
  azure = false,
) => {
  const result = await (await runManaged(model, context, options, azure)).result();
  expect(result.stopReason).toBe("stop");
  return result;
};
function observe(options: object, order?: string[], includeEgress = false) {
  const observations: ResponsesPromptObservation[] = [];
  responsesPromptObserver.set(options, (observation) => {
    order?.push(includeEgress ? `observe:${observation.egress}` : "observe");
    observations.push(observation);
  });
  return observations;
}
function expectObservations(
  observations: ResponsesPromptObservation[],
  egress: string,
  prompt: string,
  count = 1,
) {
  expect(observations).toEqual(
    Array.from({ length: count }, () => ({
      egress,
      payloadVariant: "initial",
      promptSource: "instructions",
      expectedChars: prompt.length,
      observedChars: prompt.length,
      matchesAssembledPrompt: true,
    })),
  );
  expect(JSON.stringify(observations)).not.toContain(prompt);
}

function mockSse(order?: string[], onRequest?: (request: Record<string, unknown>) => void) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      order?.push("fetch");
      if (onRequest) {
        onRequest(await fixtures.requestBody(init));
      }
      return fixtures.sseResponse([
        fixtures.completedResponse("resp_test", [], { usage: fixtures.responseUsage }),
      ]);
    }),
  );
}

async function runObservedRequest(params: {
  context: Context;
  model?: Model;
  options?: Record<string, unknown>;
}) {
  const options = { apiKey: "test-key", ...params.options };
  const requestStart = sdkState.requests.length;
  const orderStart = sdkState.order.length;
  sdkState.outcomes = [new Error("stop after request")];
  const observations = observe(options, sdkState.order);
  const stream = await runManaged(params.model ?? fixtures.createModel(), params.context, options);
  expect((await stream.result()).stopReason).toBe("error");
  return {
    observations,
    order: sdkState.order.slice(orderStart),
    requests: sdkState.requests.slice(requestStart),
  };
}

beforeEach(() => {
  sdkState.outcomes = [];
  sdkState.order = [];
  sdkState.requests = [];
  configureAiTransportHost(initialHost);
});

afterEach(() => {
  cleanupSessionResources();
  closeOpenAICodexWebSocketSessions();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenAICodexWebSocketStateForTest();
  configureAiTransportHost(initialHost);
});

describe("OpenAI Responses provider prompt observer", () => {
  it("checkpoints tool history after a saved runtime system update", async () => {
    configureAiTransportHost({ immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData } });
    const model = fixtures.createModel({
      id: "gpt-6-astra",
      reasoning: true,
      compat: { cachesInstructions: false },
    });
    const historicalToolText = "historical tool output";
    const nextQuestion = "next question";
    const context: Context = {
      systemPrompt: "Stable instructions",
      preparedSystemPrompt: prepareSystemPrompt("Stable instructions"),
      messages: [
        fixtures.userMessage("Earlier runtime facts", 1, {
          operatorMessage: { turnScoped: false },
          runtimeContext: {},
        }),
        fixtures.userMessage("Look up the record", 2),
        fixtures.createAssistant(
          model,
          [{ type: "toolCall", id: "call_lookup", name: "lookup", arguments: {} }],
          { stopReason: "toolUse", timestamp: 3 },
        ),
        {
          role: "toolResult",
          toolCallId: "call_lookup",
          toolName: "lookup",
          content: [{ type: "text", text: historicalToolText }],
          isError: false,
          timestamp: 4,
        },
      ],
    };
    context.messages = context.messages.map(freezeJsonSnapshot);
    const options = { ...sdkOptions, transport: "sse", reasoningEffort: "low" };
    sdkState.outcomes = ["resp_first", "resp_next"].map((id) => fixtures.completedSdkResponse(id));
    const first = await managedResult(model, context, options);
    expect(first).toHaveProperty("openclawResponsesInputReplay.reasoning.prefixHash");

    context.messages.push(
      freezeJsonSnapshot(first),
      freezeJsonSnapshot(fixtures.userMessage(nextQuestion, 5)),
    );
    const stringify = vi.spyOn(JSON, "stringify");
    const second = await managedResult(model, context, options);
    const encoded = stringify.mock.calls.map(([value]) => value);
    stringify.mockRestore();

    expect(second).toHaveProperty("openclawResponsesInputReplay.reasoning.prefixHash");
    expect(encoded.filter((value) => value === nextQuestion)).toHaveLength(1);
    expect(encoded.filter((value) => value === historicalToolText)).toHaveLength(0);
  });

  it.each(["string input", "missing terminal output"])(
    "preserves %s without a checkpoint measurement",
    async (shape) => {
      const response = fixtures.completedSdkResponse("resp_unbound_shape");
      if (shape === "missing terminal output") {
        response.data = fixtures.responseEvents({
          type: "response.completed",
          response: {
            id: "resp_unbound_shape",
            status: "completed",
            usage: fixtures.responseUsage,
          },
        });
      }
      sdkState.outcomes = [response];
      const { model, context } = priorTurnCase();
      const result = await managedResult(model, context, {
        ...sdkOptions,
        transport: "sse",
        onPayload:
          shape === "string input"
            ? () => ({ model: model.id, input: "hello", stream: true })
            : undefined,
      });
      if (shape === "string input") {
        expect(sdkState.requests[0]?.input).toBe("hello");
      }
      expect(result.errorMessage).toBeUndefined();
    },
  );

  it("isolates edits to embedded instructions from later requests", async () => {
    configureAiTransportHost({ immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData } });
    const model = fixtures.createModel({ reasoning: true, compat: { cachesInstructions: false } });
    const context = fixtures.createContext("Original instructions");
    context.preparedSystemPrompt = prepareSystemPrompt("Original instructions");
    const options = { ...sdkOptions, transport: "sse" };
    sdkState.outcomes = ["first", "hook", "last"].map((id) => fixtures.completedSdkResponse(id));
    await managedResult(model, context, options);
    await managedResult(model, context, {
      ...options,
      onPayload: (payload: { input: Array<{ content: Array<{ text: string }> }> }) => {
        const instruction = payload.input[0]?.content[0];
        if (!instruction) {
          throw new Error("missing embedded instructions");
        }
        instruction.text = "Hook instructions";
      },
    });
    await managedResult(model, context, options);
    expect(sdkState.requests.map((_, index) => JSON.parse(requestInput(index))[0])).toEqual([
      fixtures.inputMessage("Original instructions", "developer"),
      fixtures.inputMessage("Hook instructions", "developer"),
      fixtures.inputMessage("Original instructions", "developer"),
    ]);
  });

  it("keeps terminal reasoning when its ciphertext changes after streaming", async () => {
    const { model, context } = priorTurnCase();
    const reasoning = {
      type: "reasoning",
      id: "rs_streamed",
      content: [],
      summary: [],
      encrypted_content: "opaque-streamed-reasoning",
    };
    sdkState.outcomes.push({
      response: new Response(null, { status: 200 }),
      data: fixtures.responseEvents(
        { type: "response.output_item.added", output_index: 0, item: reasoning },
        { type: "response.output_item.done", output_index: 0, item: reasoning },
        fixtures.completedResponse(
          "resp_streamed_reasoning",
          [{ ...reasoning, encrypted_content: "opaque-terminal-reasoning" }],
          { usage: { input_tokens: 500, output_tokens: 25, total_tokens: 525 } },
        ),
      ),
    });
    const result = await managedResult(model, context, { ...sdkOptions, transport: "sse" });
    expect(result.content[0]).toMatchObject({
      type: "thinking",
      thinkingSignature: expect.stringContaining("opaque-terminal-reasoning"),
    });
  });

  it("retries encrypted reasoning rejected by the SDK response.failed drain", async () => {
    const model = fixtures.createModel({
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    const context = fixtures.createPriorTurnContext(model, identity, true);
    const onResponse = vi.fn();
    const options = { apiKey: createJwt(), ...identity, onResponse };
    const observations = observe(options);
    const failureMessage =
      "400 The encrypted content [REDACTED] could not be verified. " +
      "Reason: Encrypted content could not be decrypted or parsed.";
    const failedResponse: SdkResponse = {
      data: fixtures.responseEvents(
        { type: "response.created", response: { id: "resp_rejected" } },
        {
          type: "response.failed",
          response: {
            id: "resp_rejected",
            status: "failed",
            error: { code: null, message: failureMessage },
          },
        },
      ),
      response: new Response(null, {
        status: 200,
        headers: {
          "openai-model": "gpt-5.4-stale-rejected-attempt",
          "x-request-id": "req_rejected",
        },
      }),
    };
    const recoveredResponse = fixtures.completedSdkResponse("resp_recovered");
    recoveredResponse.response = new Response(null, {
      status: 200,
      headers: { "x-request-id": "req_recovered" },
    });
    sdkState.outcomes = [failedResponse, recoveredResponse];

    const stream = await runManaged(model, context, options);
    const eventTypes = await collectEventTypes(stream);
    const result = await stream.result();
    expect(result).toMatchObject({ stopReason: "stop" });
    expect(result.responseModel).toBeUndefined();

    expect(requestInput(0)).toContain(reasoningCiphertext);
    expect(requestInput(1)).not.toContain(reasoningCiphertext);
    expect(observations.map((observation) => observation.payloadVariant)).toEqual([
      "initial",
      "reasoning-stripped",
    ]);
    expect(onResponse.mock.calls.map(([response]) => response.headers["x-request-id"])).toEqual([
      "req_rejected",
      "req_recovered",
    ]);
    expect(eventTypes).toEqual(["start", "done"]);
  });

  it("observes the async replacement immediately before final transformed egress", async () => {
    const prompt = "PRIVATE-FINAL-TRANSFORMED-PROMPT";
    const tool = (name: string) => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    });
    configureAiTransportHost({
      ...initialHost,
      plugin: {
        ...initialHost.plugin,
        resolveTransportTurnState: () => ({ metadata: { host: "added" } }),
      },
    });
    const options = {
      openclawCodeModeToolSurface: true,
      openclawCodeModeAllowedHostedToolTypes: new Set(["web_search"]),
      onPayload: async (payload: unknown) => {
        await Promise.resolve();
        const request = payload as { metadata?: Record<string, string> };
        expect(request.metadata).toEqual({ host: "added" });
        return {
          model: "gpt-5.4",
          stream: true,
          metadata: { ...request.metadata, caller: "kept" },
          input: [
            { type: "message", role: "developer", content: prompt },
            {
              type: "message",
              role: "user",
              content: [{ type: "input_image", image_url: "data:image/png;base64,invalid!" }],
            },
          ],
          tools: [
            tool("exec"),
            tool("wait"),
            tool("rogue"),
            { type: "web_search" },
            { type: "file_search" },
          ],
        };
      },
    };
    const run = await runObservedRequest({
      context: fixtures.createContext(prompt, { tools: [tool("exec"), tool("wait")] as never }),
      options,
    });

    expect(run.order).toEqual(["observe", "openai.create"]);
    expect(run.observations[0]?.matchesAssembledPrompt).toBe(true);
    expect(run.requests[0]?.metadata).toEqual({ caller: "kept", host: "added" });
    expect(run.requests[0]?.tools).toEqual([tool("exec"), tool("wait"), { type: "web_search" }]);
    expect(JSON.stringify(run.requests[0]?.input)).toContain("omitted image payload");
  });

  it("uses cache-boundary and surrogate normalization as the expected prompt owner", async () => {
    const systemPrompt = `stable${SYSTEM_PROMPT_CACHE_BOUNDARY}dynamic\ud800`;
    const normalizedPrompt = "stable\ndynamic";
    const run = await runObservedRequest({ context: fixtures.createContext(systemPrompt) });

    expect(run.observations[0]).toMatchObject({
      expectedChars: normalizedPrompt.length,
      observedChars: normalizedPrompt.length,
      matchesAssembledPrompt: true,
    });
    expect(run.requests[0]?.instructions).toBe(normalizedPrompt);
  });

  it("observes each native WebSocket connection-limit dispatch before send", async () => {
    const prompt = "PRIVATE-NATIVE-WEBSOCKET-PROMPT";
    const model = nativeModel();
    const context = { ...fixtures.createPriorTurnContext(model, identity), systemPrompt: prompt };
    const order: string[] = [];
    const sentRequests: Array<Record<string, unknown>> = [];
    const connections = installWebSocket(
      (socket, payload) => {
        order.push("send");
        sentRequests.push(JSON.parse(payload) as Record<string, unknown>);
        const event =
          socket.connectionId === 1
            ? { type: "error", error: { code: "websocket_connection_limit_reached" } }
            : fixtures.completedResponse("resp_ws", [], { usage: fixtures.responseUsage });
        queueMicrotask(() => emitWebSocket(socket, event));
      },
      true,
      { deferReply: false, trackReadyState: false },
    );
    vi.stubGlobal("fetch", vi.fn());
    const options = { apiKey: createJwt(), transport: "websocket" as const, ...identity };
    const observations = observe(options, order);

    const result = await streamOpenAICodexResponses(model, context, options).result();

    expect(result.stopReason).toBe("stop");
    expect(connections.sockets).toHaveLength(2);
    expect(order).toEqual(["observe", "send", "observe", "send"]);
    expect(sentRequests.map((request) => request.instructions)).toEqual([prompt, prompt]);
    expectObservations(observations, "native-codex-websocket", prompt, 2);
  });

  it.each(["before", "after"])(
    "forwards simple-option observation through async payload replacement and fallback %s send",
    async (phase) => {
      const prompt = `PRIVATE-${phase}-SEND-FALLBACK-PROMPT`;
      const order: string[] = [];
      if (phase === "before") {
        vi.stubGlobal("WebSocket", function FailingWebSocket() {
          throw new Error("websocket connect failed");
        });
      } else {
        installWebSocket(
          (socket) => {
            order.push("send");
            queueMicrotask(() =>
              socket.dispatchEvent(
                Object.assign(new Event("error"), { message: "connection dropped after send" }),
              ),
            );
          },
          true,
          { deferReply: false, trackReadyState: false },
        );
      }
      let sentRequest: Record<string, unknown> | undefined;
      mockSse(order, (request) => {
        sentRequest = request;
      });
      const options = {
        apiKey: createJwt(),
        transport: "auto" as const,
        onPayload: async (body: unknown) => {
          await Promise.resolve();
          return { ...(body as Record<string, unknown>), finalTransform: true };
        },
      };
      const observations = observe(options, order, true);

      const result = await streamSimpleOpenAICodexResponses(
        nativeModel(),
        fixtures.createContext(prompt),
        options,
      ).result();

      expect(result.stopReason).toBe("stop");
      expect(order).toEqual([
        ...(phase === "after" ? ["observe:native-codex-websocket", "send"] : []),
        "observe:native-codex-sse",
        "fetch",
      ]);
      expect(observations.map((entry) => entry.egress)).toEqual([
        ...(phase === "after" ? ["native-codex-websocket"] : []),
        "native-codex-sse",
      ]);
      expect(sentRequest).toMatchObject({ instructions: prompt, finalTransform: true });
      expectObservations(
        observations.filter((entry) => entry.egress === "native-codex-sse"),
        "native-codex-sse",
        prompt,
      );
    },
  );

  it("sanitizes unpaired surrogates in native ChatGPT Responses instructions", async () => {
    const sent: Array<Record<string, unknown>> = [];
    mockSse(undefined, (request) => {
      sent.push(request);
    });
    const apiKey = createJwt();
    const options = { apiKey, transport: "sse" as const };
    const observations = observe(options);
    const run = (systemPrompt: string, runOptions = { apiKey, transport: "sse" as const }) =>
      streamOpenAICodexResponses(
        nativeModel(),
        fixtures.createContext(systemPrompt),
        runOptions,
      ).result();

    expect((await run("You are helpful.\ud800", options)).stopReason).toBe("stop");
    expect((await run("\ud800")).stopReason).toBe("stop");
    expect(sent.map((request) => request.instructions)).toEqual([
      "You are helpful.",
      "You are a helpful assistant.",
    ]);
    expectObservations(observations, "native-codex-sse", "You are helpful.");
  });
});
