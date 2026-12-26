import {
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE as AMBIGUOUS_DISPATCH,
  type AssistantMessage,
  type Context,
  type Model,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { WebSocketError } from "openai/resources/responses/internal-base.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../../../../src/config/plugin-auto-enable.test-helpers.js";
import { isRetryableAssistantError } from "../../../../src/llm/utils/retry.js";
import type { ProviderPlugin } from "../../../../src/plugins/provider-plugin.types.js";
import { createEmptyPluginRegistry } from "../../../../src/plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../../../src/plugins/runtime/generation-scope.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { writerState } from "../provider-state.test-support.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { createOpenAIResponsesClient as createClient } from "../providers/openai-provider-client.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { modelRequestBodyState } from "./model-request-body.js";
import {
  OpenAIResponsesWebSocketSafeRetryError,
  responsesPromptObserver,
  responsesServiceTierObserver,
  type ResponsesPromptObservation,
  type ResponsesServiceTierObservation,
} from "./openai-responses-contracts.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";
import {
  message as responseMessage,
  outputItem,
  tool,
} from "./openai-responses-stream-parity.test-helpers.js";
import {
  withProviderAcceptanceObserver,
  type ProviderAcceptance,
} from "./transport-stream-shared.js";

type StreamMessage =
  | { type: "open" }
  | { type: "error"; error: Error }
  | { type: "close"; code: number }
  | { type: "delay"; ms: number }
  | { type: "message"; message: Record<string, unknown> };

const transport = vi.hoisted(() => ({
  handshakeMessages: [] as StreamMessage[],
  responseBatches: [] as StreamMessage[][],
  sdkOutcomes: [] as Array<Error | SdkResponse>,
  sdkRequests: [] as Array<Record<string, unknown>>,
  sdkBodies: [] as Uint8Array<ArrayBuffer>[],
  closeCount: 0,
  wsClients: [] as Array<{ apiKey?: string; baseURL?: string }>,
  wsOptions: [] as Array<{ headers?: Record<string, string> }>,
  wsRequests: [] as Array<Record<string, unknown>>,
}));

vi.mock("openai", async () => {
  const { createResponsesSdkMock } = await import("./openai-responses-sdk.test-support.js");
  return createResponsesSdkMock({
    outcomes: transport.sdkOutcomes,
    requests: transport.sdkRequests,
    requestBodies: transport.sdkBodies,
  });
});

vi.mock("openai/resources/responses/ws.js", () => ({
  ResponsesWS: class MockResponsesWS {
    socket = { readyState: 1 };
    private responseMessages: StreamMessage[] = [];

    constructor(
      client: { apiKey?: string; baseURL?: string },
      options: { headers?: Record<string, string> },
    ) {
      transport.wsClients.push(client);
      transport.wsOptions.push(options);
    }

    send(request: Record<string, unknown>) {
      this.sendRaw(JSON.stringify(request));
    }

    sendRaw(wire: string) {
      transport.wsRequests.push(JSON.parse(wire));
      this.responseMessages = transport.responseBatches.shift() ?? [];
    }

    close() {
      transport.closeCount += 1;
      this.socket.readyState = 3;
    }

    on(_event: string, _listener: (error: Error) => void) {
      return this;
    }

    stream() {
      const handshake = transport.handshakeMessages.shift() ?? { type: "open" as const };
      const readResponses = () => this.responseMessages;
      return (async function* () {
        yield handshake;
        if (handshake.type !== "open") {
          return;
        }
        for (const streamMessage of readResponses()) {
          if (streamMessage.type === "delay") {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, streamMessage.ms);
            });
            continue;
          }
          yield streamMessage;
        }
      })();
    }
  },
}));

import { createOpenAIResponsesTransportStreamFn as createStreamFn } from "./openai-responses-client.js";
import { createOpenAIResponsesWebSocketStream as createSocketStream } from "./openai-responses-websocket.js";
import { collectEventTypes } from "./openai-stream-cases.test-support.js";

const initialHost = getAiTransportHost();
const model = makeProviderModel("openai-responses", "openai", "gpt-5.6-luna", {
  name: "GPT-5.6 Luna",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  contextWindow: 200_000,
  maxTokens: 8192,
});

function history(...messages: Context["messages"]): Context {
  return { messages, tools: [] };
}

function user(text: string, timestamp: number) {
  return { role: "user" as const, content: text, timestamp };
}

function completedEvent(responseId: string, content?: string | Array<Record<string, unknown>>) {
  const output =
    typeof content === "string"
      ? [
          {
            ...responseMessage(`msg_${responseId}`, content, "final_answer"),
            content: [
              {
                text: content,
                type: "output_text",
                annotations: [{ type: "url_citation", url: "https://example.test/source" }],
                logprobs: [{ token: content, logprob: -0.1 }],
              },
            ],
          },
        ]
      : (content ?? []);
  return {
    type: "response.completed",
    response: {
      id: responseId,
      status: "completed",
      output,
      usage: {
        input_tokens: 5,
        output_tokens: output.length > 0 ? 3 : 0,
        total_tokens: output.length > 0 ? 8 : 5,
      },
    },
  };
}

function message(event: Record<string, unknown>): StreamMessage {
  return { type: "message", message: event };
}

function reply(responseId: string, content?: string | Array<Record<string, unknown>>) {
  return [message(completedEvent(responseId, content))];
}

function rejectionBatch(code: string, text: string, param?: string): StreamMessage[] {
  return [{ type: "error", error: wrappedSdkServerError({ code, message: text, param }) }];
}

function expectCounts(websocket: number, sse: number, clients?: number) {
  expect(transport.wsRequests).toHaveLength(websocket);
  expect(transport.sdkRequests).toHaveLength(sse);
  if (clients !== undefined) {
    expect(transport.wsOptions).toHaveLength(clients);
  }
}

function promptPaths(observations: ResponsesPromptObservation[]) {
  return observations.map(({ egress, payloadVariant }) => ({ egress, payloadVariant }));
}

function wrappedSdkServerError(params: {
  code: string;
  message: string;
  param?: string;
}): WebSocketError {
  const event = {
    type: "error",
    error: {
      type: "invalid_request_error",
      code: params.code,
      message: params.message,
      param: params.param ?? null,
    },
    status: 400,
  };
  return new WebSocketError(JSON.stringify(event), event as never);
}

function toolCallResponse(responseId: string): StreamMessage[] {
  const functionCall = tool("read", '{"path":"README.md"}', "completed", "read");
  const position = { output_index: 0, item_id: functionCall.id };
  return [
    message(outputItem("added", { ...functionCall, arguments: "", status: "in_progress" }, 0)),
    message({
      type: "response.function_call_arguments.delta",
      ...position,
      delta: functionCall.arguments,
    }),
    message({
      type: "response.function_call_arguments.done",
      ...position,
      name: functionCall.name,
      arguments: functionCall.arguments,
    }),
    message(outputItem("done", functionCall, 0)),
    message(completedEvent(responseId, [functionCall])),
  ];
}

function sdkCompletion(responseId: string): SdkResponse {
  return sdkEvent(completedEvent(responseId));
}

function sdkEvent(event: Record<string, unknown>): SdkResponse {
  return {
    data: (async function* () {
      yield event;
    })(),
    response: new Response(null, { status: 200 }),
  };
}

async function run(
  context: Context,
  overrides: NonNullable<Parameters<ReturnType<typeof createStreamFn>>[2]> & {
    model?: Model<"openai-responses">;
    observations?: ResponsesPromptObservation[];
    acceptanceObserver?: (acceptance: ProviderAcceptance) => void;
  } = {},
): Promise<AssistantMessage> {
  const {
    model: selected = model,
    observations,
    acceptanceObserver,
    ...requestOptions
  } = overrides;
  const options = {
    apiKey: "test-key",
    sessionId: "session-1",
    [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session-1"),
    transport: "websocket-cached" as const,
    reasoningEffort: "low" as const,
    ...requestOptions,
  };
  if (acceptanceObserver) {
    withProviderAcceptanceObserver(options, acceptanceObserver);
  }
  if (observations) {
    responsesPromptObserver.set(options, (observation) => observations.push(observation));
  }
  const stream = await createStreamFn()(selected, context, options);
  return stream.result();
}

describe("native OpenAI Responses WebSocket client integration", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
    cleanupSessionResources();
    transport.closeCount = 0;
    for (const value of Object.values(transport)) {
      if (Array.isArray(value)) {
        value.length = 0;
      }
    }
    let turn = 0;
    configureAiTransportHost({
      ...initialHost,
      plugin: {
        ...initialHost.plugin,
        resolveTransportTurnState: ({ context }) => {
          turn += 1;
          return {
            headers: {
              "x-openclaw-session-id": context.sessionId ?? "",
              "x-openclaw-turn-id": `turn-${turn}`,
              "x-openclaw-turn-attempt": "1",
            },
            metadata: {
              openclaw_session_id: context.sessionId ?? "",
              openclaw_turn_id: `turn-${turn}`,
              openclaw_turn_attempt: "1",
              openclaw_transport: context.transport,
            },
            websocket: {
              headers: {
                "x-client-request-id": context.sessionId ?? "",
                "x-openclaw-session-id": context.sessionId ?? "",
                "x-provider-route": "route-a",
              },
              degradeCooldownMs: 1_000,
            },
          };
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupSessionResources();
    configureAiTransportHost(initialHost);
  });

  it("observes the dispatched WebSocket service tier and raw terminal downgrade", async () => {
    const completed = completedEvent("resp_tier", "ok");
    transport.responseBatches.push([
      message({
        ...completed,
        response: {
          ...completed.response,
          model: "fixture-served",
          service_tier: "default",
          usage: {
            ...completed.response.usage,
            input_tokens_details: { cached_tokens: 3, cache_write_tokens: 0 },
          },
        },
      }),
    ]);
    const observations: ResponsesServiceTierObservation[] = [];
    const options = {
      apiKey: "test-key",
      transport: "websocket" as const,
      onPayload: (payload: unknown) => ({
        ...(payload as Record<string, unknown>),
        service_tier: "ultrafast",
      }),
    };
    responsesServiceTierObserver.set(options, (observation) => observations.push(observation));
    const stream = await createStreamFn()(model, history(user("hello", 1)), options);
    expect((await stream.result()).stopReason).toBe("stop");
    expect(transport.wsRequests[0]?.service_tier).toBe("ultrafast");
    expect(observations).toEqual([
      {
        requestedTier: "ultrafast",
        responseTier: "default",
        responseId: "resp_tier",
        responseModel: "fixture-served",
        inputTokens: 5,
        cachedTokens: 3,
      },
    ]);
  });

  it.each([
    { tier: "ultrafast", omit: false, expected: 0.072 },
    { tier: "ultrafast", omit: true, expected: 0.012 },
    { tier: "fast", omit: false, expected: 0.024 },
  ])(
    "prices WebSocket tier $tier after serialization (omit=$omit)",
    async ({ tier, omit, expected }) => {
      const completed = completedEvent("priced", "ok");
      completed.response.usage = { input_tokens: 1_000, output_tokens: 1_000, total_tokens: 2_000 };
      transport.responseBatches.push([message(completed)]);
      const result = await (
        await createStreamFn()(
          {
            ...model,
            id: "gpt-6.1-sol",
            cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
          },
          history(user("hello", 1)),
          {
            apiKey: "test-key",
            transport: "websocket",
            onPayload: (payload: unknown) => ({
              ...(payload as Record<string, unknown>),
              service_tier: tier,
              ...(omit
                ? {
                    toJSON(this: Record<string, unknown>) {
                      const wire = { ...this };
                      delete wire.toJSON;
                      delete wire.service_tier;
                      return wire;
                    },
                  }
                : {}),
            }),
          },
        )
      ).result();
      expect(transport.wsRequests[0]?.service_tier).toBe(omit ? undefined : tier);
      expect(result.stopReason).toBe("stop");
      expect(result.usage.cost.total).toBeCloseTo(expected, 10);
    },
  );

  it.each(["after-output", "registered-hook", "active-hook", "no-fast"] as const)(
    "recovers tier rejection only before output: %s",
    async (shape) => {
      const onActiveResponse = vi.fn();
      const rejection = {
        code: "invalid_request_error",
        type: "invalid_request_error",
        param: "service_tier",
        message: "Invalid service_tier argument",
      };
      transport.responseBatches.push([
        ...(shape === "active-hook"
          ? [message({ type: "response.created", response: { id: "resp_active" } })]
          : []),
        ...(shape === "after-output"
          ? [
              message({
                type: "response.output_item.added",
                output_index: 0,
                item: { type: "web_search_call", id: "ws_started", status: "in_progress" },
              }),
            ]
          : []),
        message({
          type: "response.failed",
          response: { id: "resp_tier_error", status: "failed", error: rejection, output: [] },
        }),
      ]);
      transport.sdkOutcomes.push(sdkCompletion("resp_tier_recovered"));
      const observations: ResponsesServiceTierObservation[] = [];
      const options = {
        apiKey: "synthetic-key",
        transport: "websocket-cached" as const,
        sessionId: "tier-recovery-session",
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState("tier-recovery-session"),
        ...(shape.endsWith("hook") ? { onActiveResponse } : {}),
        onPayload: (payload: unknown) => {
          if (!isRecord(payload)) {
            throw new Error("Expected a request object");
          }
          payload.service_tier = "ultrafast";
        },
      };
      responsesServiceTierObserver.set(options, (observation) => observations.push(observation));
      const replay = vi.fn();
      modelRequestBodyState(options).onReplayOverride = replay;
      const stream = await createStreamFn()(
        {
          ...model,
          id: "gpt-6-astra",
          ...(shape === "no-fast" && {
            compat: { supportedServiceTiers: ["default", "ultrafast"] },
          }),
        },
        history(user("hello", 1)),
        options,
      );
      const result = await stream.result();
      expect(onActiveResponse).toHaveBeenCalledTimes(shape === "active-hook" ? 1 : 0);
      expect(replay.mock.calls).toEqual(
        transport.sdkRequests.map((request) => [{ service_tier: request.service_tier }]),
      );
      if (shape === "after-output" || shape === "active-hook") {
        expect(result.stopReason).toBe("error");
        expect(transport.sdkRequests).toHaveLength(0);
        expect(observations).not.toContainEqual({ requestedTier: "ultrafast", rejected: true });
      } else {
        expect(result.stopReason).toBe("stop");
        expect(transport.sdkRequests).toHaveLength(1);
        expect(transport.sdkRequests[0]?.service_tier).toBe(
          shape === "no-fast" ? "default" : "priority",
        );
        expect(observations).toContainEqual({ requestedTier: "ultrafast", rejected: true });
      }
    },
  );

  it.each(["short", "none"] as const)(
    "preserves affinity policy and WebSocket acceptance with %s retention",
    async (cacheRetention) => {
      transport.responseBatches.push(reply("resp_accepted", "ok"));
      const acceptanceObserver = vi.fn();

      const result = await run(history(user("hello", 1)), {
        acceptanceObserver,
        cacheRetention,
        model: { ...model, compat: { sendSessionIdHeader: true } },
      });

      expect(result.stopReason).toBe("stop");
      expect(acceptanceObserver).toHaveBeenCalledWith({ kind: "provider_stream_opened" });
      expect(transport.wsOptions[0]?.headers?.session_id).toBe(
        cacheRetention === "short" ? "session-1" : undefined,
      );
      expect(transport.wsOptions[0]?.headers?.["x-client-request-id"]).toBe("session-1");
    },
  );

  it.each([
    { explicit: undefined, key: "session-1", ttl: { ttl: "30m" } },
    { explicit: "short", key: "session-1", ttl: undefined },
    { explicit: "none", key: undefined, ttl: undefined },
  ] as const)("preserves WebSocket cache precedence with explicit $explicit", async (row) => {
    vi.stubEnv("OPENCLAW_CACHE_RETENTION", "long");
    transport.responseBatches.push(reply("resp_env", "ok"));
    const result = await run(history(user("hello", 1)), {
      cacheRetentionDefault: "none",
      cacheRetention: row.explicit,
      model: { ...model, compat: { sendSessionIdHeader: true } },
    });
    expect(result.stopReason).toBe("stop");
    expect(transport.wsRequests[0]?.prompt_cache_key).toBe(row.key);
    expect(transport.wsRequests[0]?.prompt_cache_options).toEqual(row.ttl);
    expect(transport.wsOptions[0]?.headers?.session_id).toBe(row.key);
  });

  it.each(["none", "short", "long"] as const)(
    "keeps cache default %s consistent in WebSocket payload and headers",
    async (cacheRetentionDefault) => {
      transport.responseBatches.push(reply("resp_default", "ok"));
      const result = await run(history(user("hello", 1)), {
        cacheRetentionDefault,
        model: { ...model, compat: { sendSessionIdHeader: true } },
      });
      expect(result.stopReason).toBe("stop");
      expect(transport.wsRequests[0]?.prompt_cache_key).toBe(
        cacheRetentionDefault === "none" ? undefined : "session-1",
      );
      expect(transport.wsRequests[0]?.prompt_cache_options).toEqual(
        cacheRetentionDefault === "long" ? { ttl: "30m" } : undefined,
      );
      expect(transport.wsOptions[0]?.headers?.session_id).toBe(
        cacheRetentionDefault === "none" ? undefined : "session-1",
      );
      expect(transport.wsOptions[0]?.headers?.["x-provider-route"]).toBe("route-a");
    },
  );
  it("preserves explicit TTL over default none through WebSocket-to-HTTP recovery", async () => {
    transport.handshakeMessages.push({
      type: "error",
      error: new Error("fixture handshake failure"),
    });
    transport.sdkOutcomes.push(sdkCompletion("resp_recovered_default"));
    const options = {
      cacheRetentionDefault: "none" as const,
      promptCacheTtl: "12h" as const,
      model: { ...model, compat: { sendSessionIdHeader: true } },
    };
    const onDigest = vi.fn();
    modelRequestBodyState(options).onRequestDigest = onDigest;
    const result = await run(history(user("hello", 1)), options);
    expect(onDigest).toHaveBeenCalledWith(expect.any(String));
    expect(result.stopReason).toBe("stop");
    expect(transport.sdkRequests[0]).toMatchObject({
      prompt_cache_key: "session-1",
      prompt_cache_options: { ttl: "12h" },
    });
    expect(transport.wsOptions[0]?.headers?.session_id).toBe("session-1");
  });

  it("preserves nonconflicting turn headers with an explicit OpenCode session", async () => {
    transport.responseBatches.push(reply("resp_accepted", "ok"));

    const result = await run(history(user("hello", 1)), {
      model: { ...model, headers: { "X-OpenCode-Session": "configured-session" } },
    });

    expect(result.stopReason).toBe("stop");
    expect(transport.wsOptions[0]?.headers).toMatchObject({
      "X-OpenCode-Session": "configured-session",
      "x-client-request-id": "session-1",
      "x-openclaw-session-id": "session-1",
      "x-provider-route": "route-a",
    });
  });

  it("closes the WebSocket when acceptance observation fails", async () => {
    transport.responseBatches.push(reply("resp_rejected", "ignored"));
    const hookError = new Error("acceptance observer failed");

    const result = await run(history(user("hello", 1)), {
      acceptanceObserver: () => {
        throw hookError;
      },
    });

    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "acceptance observer failed",
    });
    expect(transport.closeCount).toBe(1);
  });

  it("continues a tool loop without treating synthetic missing results as provider output", async () => {
    transport.responseBatches.push(toolCallResponse("resp_tool"), reply("resp_answer", "done"));
    const firstUser = user("read the file", 1);
    const toolCall = await run(history(firstUser));
    const block = toolCall.content.find((item) => item.type === "toolCall");
    if (!block || block.type !== "toolCall") {
      throw new Error("Expected a tool call");
    }

    const answer = await run(
      history(firstUser, toolCall, {
        role: "toolResult",
        toolCallId: block.id,
        toolName: block.name,
        content: [{ type: "text", text: "file contents" }],
        isError: false,
        timestamp: 2,
      }),
    );

    expect(answer.stopReason).toBe("stop");
    expect(transport.wsOptions).toHaveLength(1);
    expect(transport.wsRequests[1]).toMatchObject({
      previous_response_id: "resp_tool",
      input: [{ type: "function_call_output", call_id: "call_read", output: "file contents" }],
    });
  });

  it.for(["websocket", "duplicate", "changed", "tier recovery"] as const)(
    "applies final policy once and checks the actual HTTP retry after socket setup (%s)",
    async (scenario, { onTestFinished }) => {
      const {
        beginThinkingAttempt,
        clearProviderPromptState,
        getProviderPromptState,
        markRejectedThinkingRequest,
        readSessionForkContext,
        wrapStreamFnWithProviderPromptState,
      } = await import("../../../../src/agents/embedded-agent-runner/provider-prompt-state.js");
      const runId = "socket-" + scenario;
      onTestFinished(() => clearProviderPromptState(runId));
      const route = new Set<"high" | "low">();
      const rejection = "Unsupported reasoning effort";
      if (scenario === "websocket") {
        transport.responseBatches.push(reply("resp_socket", "ok"));
      } else {
        transport.handshakeMessages.push({ type: "error", error: new Error("connect failed") });
        if (scenario === "tier recovery") {
          const rejectTier = () =>
            Object.assign(new Error("Invalid service_tier argument"), { status: 400 });
          transport.sdkOutcomes.push(
            rejectTier(),
            new Error(rejection),
            rejectTier(),
            sdkCompletion("resp_retry"),
          );
        } else {
          transport.sdkOutcomes.push(new Error(rejection), sdkCompletion("resp_retry"));
        }
      }
      // A replacement hook can pin both the effort and normally varying turn metadata.
      const policy = vi.fn(async (payload: unknown) => {
        if (!isRecord(payload)) {
          throw new Error("Expected a request object");
        }
        return {
          ...payload,
          metadata: { stable: "yes" },
          ...(scenario === "tier recovery" ? { service_tier: "priority" } : {}),
          reasoning: scenario === "changed" ? payload.reasoning : { effort: "high" },
        };
      });
      const wrapped = wrapStreamFnWithProviderPromptState({
        streamFn: createStreamFn(),
        state: getProviderPromptState(runId),
        effectiveContextTokenBudget: 200_000,
        transformPayload: policy,
      });
      const request = async (level: "high" | "low") => {
        beginThinkingAttempt(runId, route, level);
        const options = {
          apiKey: "test-key",
          sessionId: runId,
          ...writerState(runId),
          transport: "websocket-cached" as const,
          reasoningEffort: level,
        };
        const stream = await wrapped(model, history(user("hello", 1)), options);
        return stream.result();
      };
      const first = await request("high");
      expect(policy).toHaveBeenCalledOnce();
      if (scenario === "websocket") {
        expect(first.stopReason).toBe("stop");
        expect(transport.wsRequests[0]?.metadata).toEqual({ stable: "yes" });
        expectCounts(1, 0);
        return;
      }
      expect(first.errorMessage).toContain(rejection);
      markRejectedThinkingRequest({
        runId,
        route,
        level: "low",
        message: rejection,
        responseApi: first.api,
      });
      const second = await request("low");
      expect(policy).toHaveBeenCalledTimes(2);
      if (scenario !== "changed") {
        expectCounts(0, scenario === "tier recovery" ? 3 : 1);
        if (scenario === "tier recovery") {
          expect(transport.sdkRequests.map((body) => body.service_tier)).toEqual([
            "priority",
            "default",
            "priority",
          ]);
        }
        expect(second.errorMessage).toContain(rejection);
        expect(
          readSessionForkContext({ runId, model, modelId: model.id }).preparedRequest,
        ).toBeUndefined();
      } else {
        expectCounts(0, 2);
        expect(second.stopReason).toBe("stop");
        expect(
          transport.sdkBodies.map((body) => JSON.parse(new TextDecoder().decode(body)).reasoning),
        ).toMatchObject([{ effort: "high" }, { effort: "low" }]);
      }
    },
  );

  it("awaits the SSE response hook before start after a WebSocket fallback", async () => {
    transport.handshakeMessages.push({ type: "error", error: new Error("connect failed") });
    transport.sdkOutcomes.push(sdkCompletion("resp_sse"));
    const order: string[] = [];
    const { promise: hookPending, resolve: releaseHook } = Promise.withResolvers<void>();
    const onResponse = vi.fn(async () => {
      order.push("hook:start");
      await hookPending;
      order.push("hook:end");
    });
    const responseStream = await createStreamFn()(model, history(user("hello", 1)), {
      apiKey: "test-key",
      sessionId: "session-1",
      ...writerState("session-1"),
      transport: "auto",
      onResponse,
    });
    const consume = collectEventTypes(responseStream, order);

    await vi.waitFor(() => expect(onResponse).toHaveBeenCalledOnce());
    expect(order).toEqual(["hook:start"]);

    releaseHook();
    await consume;
    expect((await responseStream.result()).stopReason).toBe("stop");
    expect(order.slice(0, 3)).toEqual(["hook:start", "hook:end", "start"]);
  });

  it("skips repeated WebSocket setup during the provider degradation cooldown", async () => {
    transport.handshakeMessages.push({ type: "error", error: new Error("connect failed") });
    transport.sdkOutcomes.push(sdkCompletion("resp_sse_1"), sdkCompletion("resp_sse_2"));

    const first = await run(history(user("first", 1)));
    const second = await run(history(user("second", 2)));

    expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
    expectCounts(0, 2, 1);
  });

  it.each([
    {
      code: "websocket_connection_limit_reached",
      param: undefined,
      reasoning: false,
      rejection: "safe rejection: websocket_connection_limit_reached",
    },
    {
      code: "unsupported_parameter",
      param: "previous_response_id",
      reasoning: false,
      rejection:
        "Previous response cannot be used for this organization due to Zero Data Retention.",
    },
    {
      code: "invalid_encrypted_content",
      param: "input[1].encrypted_content",
      reasoning: true,
      rejection: "encrypted reasoning could not be decrypted",
    },
  ])("recovers $code over full-history SSE", async ({ code, param, reasoning, rejection }) => {
    const options = reasoning ? { transport: "websocket" as const } : {};
    const reasoningItem = {
      type: "reasoning",
      id: "rs_rejected",
      summary: [],
      encrypted_content: "opaque-rejected-reasoning",
    };
    transport.responseBatches.push(
      reasoning
        ? [
            message(outputItem("added", reasoningItem, 0)),
            message(outputItem("done", reasoningItem, 0)),
            message(
              completedEvent("resp_1", [
                reasoningItem,
                responseMessage("msg_resp_1", "first answer", "final_answer"),
              ]),
            ),
          ]
        : reply("resp_1", "first answer"),
      rejectionBatch(code, rejection, param),
      reply("resp_3", "third answer"),
    );
    transport.sdkOutcomes.push(sdkCompletion("resp_sse"));
    const firstUser = user("first question", 1);
    const first = await run(history(firstUser), options);
    if (reasoning) {
      transport.wsRequests.length = 0;
    }
    const secondUser = user("second question", 2);
    const context = history(firstUser, first, secondUser);
    const observations: ResponsesPromptObservation[] = [];
    const sent: Record<PropertyKey, unknown> = {};
    const onDispatch = vi.fn();
    modelRequestBodyState(sent).onDispatch = onDispatch;
    const second = await run(context, { ...options, ...sent, observations });
    expect(second.stopReason).toBe("stop");
    const reported = onDispatch.mock.calls.map(([read]) => read());
    expect(reported).toHaveLength(2);
    expect(reported[1]).toEqual(["first question", "second question"]);
    expect(transport.sdkRequests).toHaveLength(1);
    if (reasoning) {
      const rejectedInput = JSON.stringify(transport.wsRequests[0]?.input);
      const strippedInput = JSON.stringify(transport.sdkRequests[0]?.input);
      expect(rejectedInput).toContain("opaque-rejected-reasoning");
      expect(strippedInput).not.toContain("opaque-rejected-reasoning");
      expect(strippedInput).toContain("first question");
    } else {
      expect(transport.wsRequests[1]).toMatchObject({
        previous_response_id: "resp_1",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "second question" }],
          },
        ],
      });
      expect(transport.closeCount).toBe(1);
      expect(transport.sdkRequests[0]).not.toHaveProperty("previous_response_id");
      expect(transport.sdkRequests[0]?.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: "user" }),
          expect.objectContaining({ role: "assistant" }),
          expect.objectContaining({ role: "user" }),
        ]),
      );
    }
    const third = await run(history(...context.messages, second, user("third question", 3)), {
      ...options,
      ...(reasoning ? { observations } : {}),
    });
    expect(third.stopReason).toBe("stop");
    if (reasoning) {
      expectCounts(2, 1);
    } else {
      expectCounts(3, 1, 2);
    }
    expect(promptPaths(observations)).toEqual([
      { egress: "responses-websocket", payloadVariant: "initial" },
      {
        egress: "responses-sdk",
        payloadVariant: reasoning ? "reasoning-stripped" : "continuation-rejected",
      },
      ...(reasoning ? [{ egress: "responses-websocket", payloadVariant: "initial" }] : []),
    ]);
  });

  it("serializes an ordinary request once and reads it back only on demand", async () => {
    const stringify = vi.spyOn(JSON, "stringify");
    const parse = vi.spyOn(JSON, "parse");
    const wholeInput = (value: unknown) =>
      typeof value === "string" && value.includes("first part") && value.includes("last part");
    try {
      const options: Record<PropertyKey, unknown> = {};
      const onDispatch = vi.fn();
      modelRequestBodyState(options).onDispatch = onDispatch;
      transport.responseBatches.push(reply("resp_once"));
      await run(history(user("first part", 1), user("last part", 2)), options);
      expect(onDispatch).toHaveBeenCalledOnce();
      expect(stringify.mock.results.filter(({ value }) => wholeInput(value))).toHaveLength(1);
      const reads = () => parse.mock.calls.filter(([json]) => wholeInput(json)).length;
      const before = reads();
      expect(onDispatch.mock.calls[0]?.[0]()).toEqual(["first part", "last part"]);
      expect(reads()).toBe(before + 1);
    } finally {
      stringify.mockRestore();
      parse.mockRestore();
    }
  });

  it("preserves the wrapped server error details and original SDK cause", async () => {
    const cause = wrappedSdkServerError({
      code: "previous_response_not_found",
      message: "previous response missing",
      param: "previous_response_id",
    });
    transport.responseBatches.push([{ type: "error", error: cause }]);
    const response = createSocketStream({
      client: createClient(model, "test-key", {}),
      request: { model: model.id, input: [] },
      mode: "websocket",
    });

    let error: unknown;
    try {
      for await (const event of response.stream) {
        void event;
      }
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(OpenAIResponsesWebSocketSafeRetryError);
    expect(error).toMatchObject({
      code: "previous_response_not_found",
      message: "previous response missing",
      param: "previous_response_id",
      status: 400,
    });
    expect((error as Error).cause).toBe(cause);
    expect(transport.closeCount).toBe(1);
  });

  it.each([
    ["invalid_websocket_request", "request may have been dispatched", AMBIGUOUS_DISPATCH],
    ["connection-close", "", AMBIGUOUS_DISPATCH],
    [
      "thinking_signature_invalid",
      "thinking signature was rejected without replayable reasoning",
      "thinking_signature_invalid",
    ],
  ])(
    "does not replay over SSE after a post-dispatch %s without compaction",
    async (code, text, expectedCode) => {
      transport.responseBatches.push(
        code === "connection-close"
          ? [{ type: "close", code: 1006 }]
          : rejectionBatch(code, text, "input"),
      );

      const result = await run(history(user("hello", 1)));

      expect(result).toMatchObject({ stopReason: "error", errorCode: expectedCode });
      expectCounts(1, 0);
      if (code === "connection-close") {
        expect(isRetryableAssistantError(result)).toBe(false);
      }
    },
  );

  it("applies the request timeout after dispatch without falling back", async () => {
    const logWarn = vi.fn();
    configureAiTransportHost({ ...getAiTransportHost(), logWarn });
    transport.responseBatches.push([{ type: "delay", ms: 25 }]);

    const result = await run(history(user("hello", 1)), { timeoutMs: 5 });

    expect(result.stopReason).toBe("error");
    expectCounts(1, 0);
    expect(transport.closeCount).toBe(1);
    expect(logWarn).toHaveBeenCalledExactlyOnceWith(
      "provider-error",
      "Model request failed",
      expect.objectContaining({ abortReason: "request_deadline" }),
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain("abortMessage");

    transport.sdkOutcomes.push(sdkCompletion("resp_sse"));
    const next = await run(history(user("next", 2)));
    expect(next.stopReason).toBe("stop");
    expect(transport.wsOptions).toHaveLength(1);
    expect(transport.sdkRequests).toHaveLength(1);
  });

  it("preserves failed terminal semantics across WebSocket and SSE without degradation", async () => {
    const failedEvent = {
      type: "response.failed",
      response: {
        id: "resp_failed",
        status: "failed",
        model: "gpt-5.6-luna-2026-08-01",
        service_tier: "priority",
        error: { code: "server_error", message: "503 temporary provider response" },
        output: [],
        usage: {
          input_tokens: 21,
          output_tokens: 4,
          total_tokens: 25,
          input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 3 },
        },
      },
    };
    const pricedModel = {
      ...model,
      cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
    } satisfies Model<"openai-responses">;
    transport.responseBatches.push([message(failedEvent)], reply("resp_next"));
    transport.sdkOutcomes.push(sdkEvent(failedEvent));

    const websocket = await run(history(user("websocket", 1)), { model: pricedModel });
    const sse = await run(history(user("sse", 2)), { model: pricedModel, transport: "sse" });

    const terminalFacts = {
      provider: "openai",
      stopReason: "error",
      errorMessage: "server_error: 503 temporary provider response",
      errorCode: "server_error",
      responseId: "resp_failed",
      responseModel: "gpt-5.6-luna-2026-08-01",
      usage: {
        input: 13,
        output: 4,
        cacheRead: 6,
        cacheWrite: 2,
        reasoningTokens: 3,
        totalTokens: 25,
      },
    };
    expect(websocket).toMatchObject(terminalFacts);
    expect(sse).toMatchObject(terminalFacts);
    expect(websocket.usage.cost.total).toBeCloseTo(0.000401, 10);
    expect(sse.usage.cost.total).toBeCloseTo(0.000401, 10);
    const classifyFailoverReason = vi.fn<NonNullable<ProviderPlugin["classifyFailoverReason"]>>(
      () => undefined,
    );
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.providers.push({
      pluginId: "openai",
      source: "test",
      provider: { id: "openai", label: "OpenAI fixture", auth: [], classifyFailoverReason },
    });
    withPluginRuntimeGenerationScope(
      {
        metadataSnapshot: createPluginMetadataSnapshot({
          manifestRegistry: makeRegistry([{ id: "openai", channels: [], providers: ["openai"] }]),
        }),
        pluginRegistry,
      },
      () => {
        expect(isRetryableAssistantError(websocket)).toBe(true);
        expect(isRetryableAssistantError(sse)).toBe(true);
        classifyFailoverReason.mockImplementation(({ code }) =>
          code === "server_error" ? "route_unavailable" : undefined,
        );
        classifyFailoverReason.mockClear();
        expect(isRetryableAssistantError(websocket)).toBe(false);
        expect(isRetryableAssistantError(sse)).toBe(false);
      },
    );
    const expectedProviderSignal = {
      provider: "openai",
      code: "server_error",
      errorMessage: terminalFacts.errorMessage,
      errorType: undefined,
      status: undefined,
    };
    expect(classifyFailoverReason.mock.calls).toEqual([
      [expectedProviderSignal],
      [expectedProviderSignal],
    ]);

    const next = await run(history(user("next", 3)), { model: pricedModel });
    expect(next.stopReason).toBe("stop");
    expectCounts(2, 1, 2);
    expect(transport.wsRequests[1]).not.toHaveProperty("previous_response_id");
  });

  it.each(["custom endpoint", "host-managed proxy and TLS"])(
    "keeps %s on guarded SSE",
    async (route) => {
      const requestModel =
        route === "custom endpoint"
          ? { ...model, baseUrl: "https://compatible.example/v1" }
          : model;
      if (route !== "custom endpoint") {
        configureAiTransportHost({ ...getAiTransportHost(), requiresManagedTransport: () => true });
      }
      transport.sdkOutcomes.push(sdkCompletion("resp_sse"));
      const result = await run(history(user("hello", 1)), { model: requestModel });
      expect(result.stopReason).toBe("stop");
      expect(transport.wsClients).toEqual([]);
      expect(transport.sdkRequests).toHaveLength(1);
    },
  );
});
