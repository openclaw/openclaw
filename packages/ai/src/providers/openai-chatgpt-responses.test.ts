import { once } from "node:events";
import { zstdDecompressSync } from "node:zlib";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createApiRegistry } from "../api-registry.js";
import {
  configureAiTransportHost,
  createAiTransportHost,
  getDefaultAiTransportHost,
  runWithAiTransportHost,
} from "../host.js";
import { responsesPromptObserver, type ResponsesPromptObservation } from "../internal/openai.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
} from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { createNodeLlmRuntime } from "../stream.js";
import { modelRequestBodyState } from "../transports/model-request-body.js";
import { withProviderAcceptanceObserver } from "../transports/transport-stream-shared.js";
import type { Context, Model, SimpleStreamOptions } from "../types.js";
import { createZeroUsage } from "../usage.test-support.js";
import { isTransientNetworkError } from "../utils/retryable-network-errors.js";
import {
  closeOpenAICodexWebSocketSessions,
  extractOpenAICodexAccountId,
  streamSimpleOpenAICodexResponses,
  streamOpenAICodexResponses,
} from "./openai-chatgpt-responses.js";
import {
  chatgptModel as model,
  chatgptContext as context,
  completedResponse as completion,
  createJwt,
  resetChatgptTransport,
  completedSseResponse,
  sseResponse,
  createLoopbackModel,
  closeServer,
  runChatgpt as run,
  installWebSocket,
  emitWebSocket as message,
} from "./openai-chatgpt-responses.test-helpers.js";

function stubTimeoutSignal(timeoutMs: number): void {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((actualTimeoutMs) => {
    expect(actualTimeoutMs).toBe(timeoutMs);
    const controller = new AbortController();
    queueMicrotask(() => {
      controller.abort(new DOMException("timed out", "TimeoutError"));
    });
    return controller.signal;
  });
}

function stubHangingFetch(timeoutMs: number): void {
  stubTimeoutSignal(timeoutMs);

  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing abort signal"));
            return;
          }

          const abort = () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException("aborted", "AbortError"),
            );
          };
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
        }),
    ),
  );
}

describe("extractOpenAICodexAccountId", () => {
  it("rejects tokens without a Codex account id", () => {
    expect(() => extractOpenAICodexAccountId(createJwt({}))).toThrow(
      "Failed to extract accountId from token",
    );
  });
});

describe("streamOpenAICodexResponses transport", () => {
  afterEach(resetChatgptTransport);

  const apiKey = createJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });

  it("unwraps sentinels before constructing ChatGPT SSE auth headers", async () => {
    const realToken = createJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-sentinel" },
    });
    const sentinel = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    configureAiTransportHost({
      resolveSecretSentinel: (value) => value.replaceAll(sentinel, realToken),
    });
    let authorization: string | null = null;
    let providerToken: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input, init) => {
        const headers = new Headers(init?.headers);
        authorization = headers.get("authorization");
        providerToken = headers.get("x-provider-token");
        return completedSseResponse();
      }),
    );

    const result = await streamOpenAICodexResponses(
      { ...model, headers: { "X-Provider-Token": `Bearer ${sentinel}` } },
      context,
      {
        apiKey: sentinel,
        transport: "sse",
      },
    ).result();

    expect(result.stopReason).toBe("stop");
    expect(authorization).toBe(`Bearer ${realToken}`);
    expect(authorization).not.toContain(sentinel);
    expect(providerToken).toBe(`Bearer ${realToken}`);
  });

  it("reconnects once when the websocket connection limit is reached", async () => {
    const { sockets } = installWebSocket((socket) =>
      message(
        socket,
        socket.connectionId === 1
          ? { type: "error", error: { code: "websocket_connection_limit_reached" } }
          : completion("resp_ws"),
      ),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await run({
      transport: "websocket",
    });

    expect(result.stopReason).toBe("stop");
    expect(sockets).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rotates cached websockets before the backend connection age limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startedAt = new Date("2026-07-03T00:00:00Z");
    vi.setSystemTime(startedAt);
    const sentConnectionIds: number[] = [];
    const { sockets } = installWebSocket((socket) => {
      sentConnectionIds.push(socket.connectionId);
      message(socket, completion("resp_" + socket.connectionId));
    });
    const sessionId = "aged-session";

    await run({
      sessionId,
      transport: "websocket-cached",
    });
    vi.setSystemTime(new Date(startedAt.getTime() + 56 * 60 * 1000));
    await run({
      sessionId,
      transport: "websocket-cached",
    });

    expect(sentConnectionIds).toEqual([1, 2]);
    expect(sockets).toHaveLength(2);
  });

  it.each(["auto", "websocket"] as const)(
    "leaves mid-stream connection expiry to transcript recovery over %s",
    async (transport) => {
      const { sockets, send, close } = installWebSocket((socket) => {
        message(socket, {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_partial", role: "assistant", content: [] },
        });
        message(socket, {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "Already visible.",
        });
        message(socket, {
          type: "error",
          error: {
            code: "websocket_connection_limit_reached",
            message: "Responses websocket connection limit reached (60 minutes).",
          },
        });
      });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const result = await run({ sessionId: "mid-stream-expiry", transport });

      expect(result).toMatchObject({
        stopReason: "error",
        content: [{ type: "text", text: "Already visible." }],
        errorCode: "ERR_WEBSOCKET_TRANSPORT",
        diagnostics: [
          {
            type: "provider_transport_failure",
            details: { eventsEmitted: true, phase: "after_message_stream_start" },
          },
        ],
      });
      expect(result.errorMessage).toContain("Responses websocket connection limit reached");
      expect(isTransientNetworkError({ code: result.errorCode })).toBe(true);
      expect(sockets).toHaveLength(1);
      expect(send).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledWith(1);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("sends the selected service tier from simple completions", async () => {
    expect(await simplePayload({ serviceTier: "priority" })).toMatchObject({
      service_tier: "priority",
    });
  });

  it.each([
    { id: "gpt-6-astra", baseUrl: "https://chatgpt.com/backend-api/codex", expected: 0.072 },
    { id: "gpt-6.1-sol", baseUrl: "https://chatgpt.com/backend-api/codex", expected: 0.072 },
    { id: "gpt-6.1-sol", baseUrl: " \t ", expected: 0.072 },
    { id: "gpt-6-astra", baseUrl: "https://proxy.example/backend-api/codex", expected: 0.012 },
    { id: "gpt-6.1-sol", baseUrl: "https://proxy.example/backend-api/codex", expected: 0.012 },
  ])("prices $id Ultrafast on $baseUrl", async ({ id, baseUrl, expected }) => {
    const event = completion();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse({
          ...event,
          response: {
            ...event.response,
            service_tier: "ultrafast",
            usage: { input_tokens: 1_000, output_tokens: 1_000, total_tokens: 2_000 },
          },
        }),
      ),
    );
    const result = await run({ transport: "sse" }, context, {
      ...model,
      id,
      baseUrl,
      cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
    });
    expect(result.stopReason).toBe("stop");
    expect(result.usage.cost.total).toBeCloseTo(expected, 10);
  });

  it.each([
    { transport: "sse", configured: "default", dispatched: "ultrafast", expected: 0.072 },
    { transport: "websocket", configured: "default", dispatched: "ultrafast", expected: 0.072 },
    { transport: "sse", configured: "ultrafast", dispatched: undefined, expected: 0.012 },
    { transport: "websocket", configured: "ultrafast", dispatched: undefined, expected: 0.012 },
    { transport: "sse", configured: "fast", dispatched: "fast", expected: 0.024 },
    { transport: "websocket", configured: "fast", dispatched: "fast", expected: 0.024 },
    {
      transport: "sse",
      configured: "default",
      dispatched: "priority",
      served: "default",
      expected: 0.012,
    },
    {
      transport: "websocket",
      configured: "default",
      dispatched: "priority",
      served: "default",
      expected: 0.012,
    },
    {
      transport: "sse",
      configured: "priority",
      dispatched: "priority",
      served: "default",
      expected: 0.024,
    },
    {
      transport: "websocket",
      configured: "priority",
      dispatched: "priority",
      served: "default",
      expected: 0.024,
    },
    {
      transport: "sse",
      configured: "priority",
      dispatched: "fast",
      served: "default",
      expected: 0.024,
    },
    {
      transport: "websocket",
      configured: "priority",
      dispatched: "fast",
      served: "default",
      expected: 0.024,
    },
    {
      transport: "sse",
      configured: "priority",
      dispatched: "default",
      served: "default",
      expected: 0.012,
    },
    {
      transport: "websocket",
      configured: "priority",
      dispatched: "default",
      served: "default",
      expected: 0.012,
    },
    {
      transport: "sse",
      configured: "priority",
      dispatched: undefined,
      served: "default",
      expected: 0.012,
    },
    {
      transport: "websocket",
      configured: "priority",
      dispatched: undefined,
      served: "default",
      expected: 0.012,
    },
    {
      transport: "sse",
      configured: "fast",
      dispatched: "fast",
      expected: 0.024,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "websocket",
      configured: "fast",
      dispatched: "fast",
      expected: 0.024,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "sse",
      configured: "default",
      dispatched: "fast",
      expected: 0.012,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "websocket",
      configured: "default",
      dispatched: "fast",
      expected: 0.012,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "sse",
      configured: "fast",
      dispatched: undefined,
      expected: 0.024,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "websocket",
      configured: "fast",
      dispatched: undefined,
      expected: 0.024,
      baseUrl: "https://proxy.example/backend-api/codex",
    },
    {
      transport: "sse",
      configured: "default",
      dispatched: "ultrafast",
      serializeWithoutTier: true,
      expected: 0.012,
    },
    {
      transport: "websocket",
      configured: "default",
      dispatched: "ultrafast",
      serializeWithoutTier: true,
      expected: 0.012,
    },
  ] as const)(
    "prices the dispatched tier $dispatched over $configured on $transport",
    async (scenario) => {
      const { transport, configured, dispatched, expected } = scenario;
      const serializeWithoutTier =
        "serializeWithoutTier" in scenario && scenario.serializeWithoutTier;
      const event = completion();
      if ("served" in scenario) {
        Object.assign(event.response, { service_tier: scenario.served });
      }
      event.response.usage = { input_tokens: 1_000, output_tokens: 1_000, total_tokens: 2_000 };
      let request: Record<string, unknown> | undefined;
      if (transport === "websocket") {
        installWebSocket((socket, body) => {
          request = JSON.parse(body);
          message(socket, event);
        });
      } else {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const sent = new Request(input, init);
            const body = Buffer.from(await sent.arrayBuffer());
            request = JSON.parse(
              (sent.headers.get("content-encoding") === "zstd"
                ? zstdDecompressSync(body)
                : body
              ).toString("utf8"),
            );
            return sseResponse(event);
          }),
        );
      }
      const result = await run(
        {
          transport,
          serviceTier: configured,
          onPayload: (payload: unknown) => {
            const body = { ...(payload as Record<string, unknown>) };
            if (dispatched === undefined) {
              delete body.service_tier;
            } else {
              body.service_tier = dispatched;
            }
            if (serializeWithoutTier) {
              return {
                ...body,
                toJSON(this: Record<string, unknown>) {
                  const encoded = { ...this };
                  delete encoded.toJSON;
                  delete encoded.service_tier;
                  return encoded;
                },
              };
            }
            return body;
          },
        },
        context,
        {
          ...model,
          id: "gpt-6.1-sol",
          baseUrl:
            ("baseUrl" in scenario ? scenario.baseUrl : undefined) ??
            "https://chatgpt.com/backend-api/codex",
          cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
        },
      );
      expect(request?.service_tier).toBe(serializeWithoutTier ? undefined : dispatched);
      expect(result.stopReason).toBe("stop");
      expect(result.usage.cost.total).toBeCloseTo(expected, 10);
    },
  );

  it("preserves max reasoning without catalog metadata", async () => {
    expect(
      await simplePayload({ reasoning: "max" }, { ...model, id: "gpt-5.6-sol" }),
    ).toMatchObject({
      reasoning: { effort: "max", summary: "auto" },
    });
  });

  it.each([
    { id: "gpt-6.1-sol", effort: "minimal", map: undefined, expected: "low" },
    { id: "gpt-6-sol", effort: "none", map: undefined, expected: "none" },
  ] as const)("normalizes raw $id $effort", async ({ id, effort, map, expected }) => {
    const payload = await capturePayload(
      context,
      { reasoningEffort: effort },
      { ...model, id, thinkingLevelMap: map },
    );
    expect(payload.reasoning).toEqual({
      effort: expected,
      ...(expected === "none" ? {} : { summary: "auto" }),
    });
  });

  it.each([
    [true, "off", undefined, undefined, undefined, "none"],
    [false, "high", ["none", "high"], undefined, undefined, undefined],
  ] as const)(
    "resolves reasoning=%s request=%s supported=%j scalar=%s off=%s",
    async (reasoning, requested, supported, scalar, off, expected) => {
      const payload = await simplePayload(
        { reasoning: requested },
        {
          ...model,
          id: "custom-reasoning",
          reasoning,
          thinkingLevelMap: { off: off ?? "none" },
          compat: {
            supportedReasoningEfforts: supported ? [...supported] : undefined,
            supportsReasoningEffort: scalar,
          },
        },
      );
      expect(payload.reasoning).toEqual(
        expected === undefined
          ? undefined
          : {
              effort: expected,
              ...(expected === "none" ? {} : { summary: "auto" }),
            },
      );
    },
  );

  it("sends strict structured output without adding tools", async () => {
    const format = {
      name: "reef_guard_verdict",
      strict: true,
      schema: { type: "object", additionalProperties: false },
    };
    const payload = await simplePayload({
      responseFormat: { type: "json_schema", json_schema: format },
    });
    expect(payload).toMatchObject({
      text: { verbosity: "low", format: { type: "json_schema", ...format } },
    });
    expect(payload).not.toHaveProperty("tools");
    expect(payload).not.toHaveProperty("tool_choice");
  });

  it("does not fall back to SSE when websocket transport is explicit", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch should not run");
    });
    vi.stubGlobal("fetch", fetchMock);
    function FailingWebSocket() {
      throw new Error("websocket connect failed");
    }
    vi.stubGlobal("WebSocket", FailingWebSocket);

    const result = await run({
      sessionId: "session-explicit-websocket",
      transport: "websocket",
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("websocket connect failed");
  });

  it("does not replay Responses item ids for store-disabled ChatGPT requests", async () => {
    let capturedPayload:
      | {
          store?: unknown;
          input?: Array<Record<string, unknown>>;
        }
      | undefined;
    const stream = streamOpenAICodexResponses(
      model,
      {
        messages: [
          {
            role: "assistant",
            api: "openai-chatgpt-responses",
            provider: model.provider,
            model: model.id,
            usage: createZeroUsage(),
            stopReason: "toolUse",
            timestamp: 1,
            content: [
              {
                type: "thinking",
                thinking: "Need a tool.",
                thinkingSignature: JSON.stringify({
                  type: "reasoning",
                  id: "rs_prior",
                  encrypted_content: "ciphertext",
                }),
              },
              {
                type: "text",
                text: "Checking.",
                textSignature: JSON.stringify({
                  v: 1,
                  id: "msg_prior",
                  phase: "commentary",
                }),
              },
              {
                type: "toolCall",
                id: "call_abc|fc_prior",
                name: "lookup",
                arguments: {},
              },
            ],
          },
        ],
      },
      {
        apiKey,
        transport: "sse",
        onPayload: (payload) => {
          capturedPayload = payload as typeof capturedPayload;
          throw new Error("stop after payload");
        },
      },
    );

    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("stop after payload");
    expect(capturedPayload?.store).toBe(false);
    const reasoningItem = capturedPayload?.input?.find((item) => item.type === "reasoning");
    expect(reasoningItem).toMatchObject({
      type: "reasoning",
      encrypted_content: "ciphertext",
      summary: [],
    });
    expect(reasoningItem).not.toHaveProperty("id");
    const messageItem = capturedPayload?.input?.find((item) => item.type === "message");
    expect(messageItem).toMatchObject({
      type: "message",
      phase: "commentary",
    });
    expect(messageItem).not.toHaveProperty("id");
    const functionCall = capturedPayload?.input?.find((item) => item.type === "function_call");
    expect(functionCall).toMatchObject({
      type: "function_call",
      call_id: "call_abc",
    });
    expect(functionCall).not.toHaveProperty("id");
  });

  it("caps oversized timeoutMs before creating request abort signals", async () => {
    stubHangingFetch(MAX_TIMER_TIMEOUT_MS);

    const stream = streamOpenAICodexResponses(model, context, {
      apiKey,
      timeoutMs: Number.MAX_SAFE_INTEGER,
      transport: "sse",
    });

    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain(`Request timed out after ${MAX_TIMER_TIMEOUT_MS}ms`);
  });

  it("honors timeoutMs for default websocket transport requests", async () => {
    stubTimeoutSignal(5);
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch should not run before websocket timeout");
    });
    vi.stubGlobal("fetch", fetchMock);
    installWebSocket(() => {}, false);

    const stream = streamOpenAICodexResponses(model, context, {
      apiKey,
      timeoutMs: 5,
    });

    const result = await stream.result();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Request timed out after 5ms");
  });

  it("does not send websocket payload after timeout fires during connect", async () => {
    let timeoutController: AbortController | undefined;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((actualTimeoutMs) => {
      expect(actualTimeoutMs).toBe(5);
      timeoutController = new AbortController();
      return timeoutController.signal;
    });
    const sendMock = vi.fn();
    class OpeningThenTimedOutWebSocket {
      send = sendMock;
      close = vi.fn();
      addEventListener(type: string, listener: (event: unknown) => void): void {
        if (type === "open") {
          queueMicrotask(() => {
            listener({});
            timeoutController?.abort(new DOMException("timed out", "TimeoutError"));
          });
        }
      }
      removeEventListener(): void {}
    }
    vi.stubGlobal("WebSocket", OpeningThenTimedOutWebSocket);

    const stream = streamOpenAICodexResponses(model, context, {
      apiKey,
      timeoutMs: 5,
    });

    const result = await stream.result();

    expect(sendMock).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Request timed out after 5ms");
  });

  it("fails closed on conflicting model evidence from a typeless SSE event", async () => {
    const events = [
      { headers: { "openai-model": "gpt-5.6-sol" } },
      {
        ...completion(),
        response: {
          ...completion().response,
          headers: { "x-openai-model": "gpt-5.6-terra-2026-08-01" },
        },
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse(...events)),
    );

    const result = await run({ transport: "sse" });
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "Conflicting OpenAI response model attestations",
    });
    expect(result.responseModel).toBeUndefined();
  });

  it("preserves model evidence carried only by the response.done alias", async () => {
    installWebSocket((socket) =>
      message(socket, {
        type: "response.done",
        response: { ...completion("resp_ws_done").response, headers: {}, model: model.id },
      }),
    );

    expect(await run({ transport: "websocket" })).toMatchObject({
      responseModel: model.id,
      stopReason: "stop",
    });
  });

  it.each([
    { type: "error", message: "Request timed out." },
    {
      type: "response.failed",
      response: {
        id: "resp_failed",
        error: { code: "server_error", message: "Request timed out." },
      },
    },
  ])("keeps only the requested pause from a stream that ends with $type", async (event) => {
    const response = sseResponse(event);
    response.headers.set("retry-after-ms", "8500");
    response.headers.set("x-private", "PRIVATE-HEADER");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(response));
    const result = await streamOpenAICodexResponses(model, context, {
      apiKey,
      transport: "sse",
    }).result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringMatching(/Request timed out\.; Retry-After: 8\.5 seconds$/),
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-HEADER");
  });

  it.each([
    [
      429,
      JSON.stringify({ error: { message: "Too many requests" } }),
      "",
      expect.stringMatching(/^429: .*Retry-After: 7 seconds/),
    ],
    [304, null, "Not Modified", "304: Not Modified"],
  ] as const)(
    "leaves HTTP %s retry ownership to the runner",
    async (status, body, statusText, errorMessage) => {
      vi.useFakeTimers();
      const prompt = "PRIVATE-NATIVE-SSE-RETRY-PROMPT";
      const observations: ResponsesPromptObservation[] = [];
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(body, {
          status,
          statusText,
          headers:
            status === 429 ? { "retry-after-ms": "not-a-number", "retry-after": "7" } : undefined,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const acceptanceObserver = vi.fn();
      const onResponse = vi.fn();
      const options = withProviderAcceptanceObserver(
        { apiKey, transport: "sse" as const, onResponse },
        acceptanceObserver,
      );
      responsesPromptObserver.set(options, (observation) => observations.push(observation));
      const pending = streamOpenAICodexResponses(
        model,
        { ...context, systemPrompt: prompt },
        options,
      ).result();
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        stopReason: "error",
        errorCode: String(status),
        errorMessage,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(acceptanceObserver).not.toHaveBeenCalled();
      expect(onResponse.mock.calls.map(([response]) => response.status)).toEqual([status]);
      expect(observations).toMatchObject([
        { egress: "native-codex-sse", payloadVariant: "initial", matchesAssembledPrompt: true },
      ]);
      expect(JSON.stringify(observations)).not.toContain(prompt);
    },
  );

  it("does not retry a non-Error rejection with a wrapped certificate code", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue({
      cause: { code: "INVALID_CA" },
      message: "fetch failed",
    });
    vi.stubGlobal("fetch", fetchMock);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const result = await run({ transport: "sse" });

    expect(result.stopReason).toBe("error");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  type Options = NonNullable<Parameters<typeof streamOpenAICodexResponses>[2]>;
  async function capturePayload(
    requestContext: Context = context,
    options: Options = {},
    requestModel: Model<"openai-chatgpt-responses"> = model,
  ) {
    let payload: Record<string, unknown> | undefined;
    const result = await streamOpenAICodexResponses(requestModel, requestContext, {
      apiKey,
      transport: "sse",
      ...options,
      onPayload: (value) => {
        payload = value as Record<string, unknown>;
        throw new Error("stop after payload");
      },
    }).result();
    expect(result).toMatchObject({ stopReason: "error", errorMessage: "stop after payload" });
    expect(payload).toBeDefined();
    return payload ?? {};
  }
  it("uses the runner handoff only for an audio-capable ChatGPT subscription model", async () => {
    const handoff = vi.fn(async () => ({
      messages: [
        {
          role: "user" as const,
          timestamp: 1,
          content: [{ type: "audio" as const, mimeType: "audio/wav", data: "UklGRgQAAABXQVZF" }],
        },
      ],
    }));
    const textOnly = await capturePayload(context, {
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
      [PROVIDER_MODEL_INPUT]: ["text", "image"],
    });
    expect(handoff).not.toHaveBeenCalled();
    expect(JSON.stringify(textOnly.input)).not.toContain("input_audio");
    const audio = await capturePayload(context, {
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
      [PROVIDER_MODEL_INPUT]: ["text", "image", "audio"],
    });
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(audio.input).toMatchObject([
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { format: "wav", data: "UklGRgQAAABXQVZF" } },
        ],
      },
    ]);
  });

  it("encodes a standalone subscription recording on the wire without an extension hook", async () => {
    const options = {
      transport: "sse" as const,
      [PROVIDER_MODEL_INPUT]: ["text" as const, "audio" as const],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [
          {
            role: "user" as const,
            timestamp: 1,
            content: [{ type: "audio" as const, mimeType: "audio/wav", data: "UklGRgQAAABXQVZF" }],
          },
        ],
      }),
    };
    for (const baseUrl of ["https://chatgpt.com/backend-api/codex", ""]) {
      const payload = await simplePayload(options, {
        ...model,
        baseUrl,
      });
      expect(payload.input).toMatchObject([
        {
          role: "user",
          content: [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRgQAAABXQVZF" }],
        },
      ]);
    }
    const relay = await simplePayload(options, {
      ...model,
      baseUrl: "https://proxy.example/backend-api/codex",
    });
    expect(relay.input).toMatchObject([
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { data: "UklGRgQAAABXQVZF", format: "wav" } },
        ],
      },
    ]);
  });

  async function simplePayload(
    options: SimpleStreamOptions,
    requestModel: Model<"openai-chatgpt-responses"> = model,
  ) {
    let payload: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body = Buffer.from(await request.arrayBuffer());
        payload = JSON.parse(
          (request.headers.get("content-encoding") === "zstd"
            ? zstdDecompressSync(body)
            : body
          ).toString("utf8"),
        );
        return completedSseResponse();
      }),
    );
    const result = await streamSimpleOpenAICodexResponses(requestModel, context, {
      apiKey,
      transport: "sse",
      ...options,
    }).result();
    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBeUndefined();
    expect(payload).toBeDefined();
    return payload ?? {};
  }
  it("sends an explicit null reasoning summary", async () => {
    expect(
      await capturePayload(context, { reasoningEffort: "medium", reasoningSummary: null }),
    ).toMatchObject({ reasoning: { effort: "medium", summary: null } });
  });

  it("sends system prompt in input and omits instructions when cachesInstructions is false", async () => {
    const payload = await capturePayload(
      {
        systemPrompt: "You are an autonomous agent.",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      },
      {},
      {
        ...model,
        id: "gpt-6.2-sol",
        reasoning: true,
        compat: { ...model.compat, cachesInstructions: false },
      },
    );
    expect(payload).not.toHaveProperty("instructions");
    expect(payload.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "You are an autonomous agent." }],
        }),
      ]),
    );
  });

  it("keeps system prompt in instructions when cachesInstructions is not false", async () => {
    const payload = await capturePayload(
      {
        systemPrompt: "You are an autonomous agent.",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      },
      {},
      {
        ...model,
        id: "gpt-6.1-sol",
        reasoning: true,
      },
    );
    expect(payload.instructions).toBe("You are an autonomous agent.");
    expect(payload.input).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "message",
          role: "developer",
        }),
      ]),
    );
  });

  it.each([{ reasoning: false }, { reasoning: true, supportsDeveloperRole: false }])(
    "keeps the prompt out of system input on ChatGPT with %o",
    async ({ reasoning, supportsDeveloperRole }) => {
      const requestModel = {
        ...model,
        baseUrl: "https://chatgpt.com/backend-api/codex",
        reasoning,
        compat: { cachesInstructions: false, supportsDeveloperRole },
      };
      const requestContext: Context = {
        systemPrompt: "Use the project guide.",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      };
      for (const baseUrl of [requestModel.baseUrl, ""]) {
        const native = await capturePayload(requestContext, {}, { ...requestModel, baseUrl });
        expect(native).toMatchObject({
          instructions: requestContext.systemPrompt,
          input: [{ role: "user" }],
        });
      }
      const relay = await capturePayload(
        requestContext,
        {},
        { ...requestModel, baseUrl: "https://relay.example.test/backend-api/codex" },
      );
      expect(relay).not.toHaveProperty("instructions");
      expect(relay.input).toMatchObject([{ role: "system" }, { role: "user" }]);
    },
  );

  it("reuses websocket continuation across turns when cachesInstructions is false", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    installWebSocket((socket, rawPayload) => {
      payloads.push(JSON.parse(rawPayload) as Record<string, unknown>);
      message(socket, completion(`resp_${payloads.length}`));
    });

    const customModel = {
      ...model,
      id: "gpt-6.2-sol",
      reasoning: true,
      compat: { ...model.compat, cachesInstructions: false },
    };
    const sessionId = "session-cached-instructions";
    const options = {
      transport: "websocket-cached" as const,
      sessionId,
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
    };

    const res1 = await run(
      options,
      {
        systemPrompt: "System Prompt 1",
        messages: [{ role: "user", content: "turn 1", timestamp: 1 }],
      },
      customModel,
    );
    expect(res1.stopReason).toBe("stop");
    expect(payloads[0]).not.toHaveProperty("instructions");
    expect(payloads[0]).not.toHaveProperty("previous_response_id");
    expect(payloads[0]?.input).toEqual([
      expect.objectContaining({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "System Prompt 1" }],
      }),
      expect.objectContaining({
        type: "message",
        role: "user",
      }),
    ]);

    const res2 = await run(
      options,
      {
        systemPrompt: "System Prompt 1",
        messages: [
          { role: "user", content: "turn 1", timestamp: 1 },
          res1,
          { role: "user", content: "turn 2", timestamp: 2 },
        ],
      },
      customModel,
    );
    expect(res2.stopReason).toBe("stop");
    expect(payloads[1]?.previous_response_id).toBe("resp_1");
    expect(payloads[1]).not.toHaveProperty("instructions");
    expect(payloads[1]?.input).toEqual([
      expect.objectContaining({
        type: "message",
        role: "user",
      }),
    ]);

    const res3 = await run(
      options,
      {
        systemPrompt: "System Prompt 2 (Changed)",
        messages: [
          { role: "user", content: "turn 1", timestamp: 1 },
          res1,
          { role: "user", content: "turn 2", timestamp: 2 },
          res2,
          { role: "user", content: "turn 3", timestamp: 3 },
        ],
      },
      customModel,
    );
    expect(res3.stopReason).toBe("stop");
    expect(payloads[2]).not.toHaveProperty("previous_response_id");
    expect(payloads[2]).not.toHaveProperty("instructions");
    expect((payloads[2]?.input as Array<Record<string, unknown>>)?.[0]).toMatchObject({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "System Prompt 2 (Changed)" }],
    });
  });

  it("keeps tool controls when a tool schema is usable", async () => {
    const payload = await capturePayload({
      ...context,
      tools: [
        {
          name: "lookup",
          description: "Look up a value.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" }, after: { type: "string" } },
            required: ["query"],
            additionalProperties: false,
          },
        },
      ],
    });

    expect(payload).toMatchObject({
      tools: [
        {
          type: "function",
          name: "lookup",
          description: "Look up a value.",
          strict: false,
          parameters: {
            type: "object",
            properties: { query: { type: "string" }, after: { type: "string" } },
            required: ["query"],
            additionalProperties: false,
          },
        },
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
  });

  it("classifies a normal WebSocket close before the terminal event as transient", async () => {
    installWebSocket((socket) =>
      socket.dispatchEvent(
        Object.assign(new Event("close"), { code: 1000, reason: "", wasClean: true }),
      ),
    );

    const result = await run({ transport: "websocket" });

    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "WebSocket closed 1000",
      errorCode: "ERR_WEBSOCKET_TRANSPORT",
    });
    expect(isTransientNetworkError({ code: result.errorCode })).toBe(true);
  });

  it("does not classify a permanent WebSocket close as transient", async () => {
    installWebSocket((socket) =>
      socket.dispatchEvent(
        Object.assign(new Event("close"), {
          code: 1008,
          reason: "policy violation: ECONNRESET",
          wasClean: true,
        }),
      ),
    );

    const result = await run({
      transport: "websocket",
    });

    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "WebSocket closed 1008 policy violation: ECONNRESET",
      errorCode: "ERR_WEBSOCKET_NON_RETRYABLE_CLOSE",
    });
    expect(isTransientNetworkError({ message: result.errorMessage, code: result.errorCode })).toBe(
      false,
    );
  });
});

describe("ChatGPT Responses runtime transport ownership", () => {
  const runtimeToken = createJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
  });

  afterEach(resetChatgptTransport);

  it.each(["websocket", "sse"] as const)(
    "reports the user text it sends over %s",
    async (transport) => {
      const bodies: string[] = [];
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      server.on("connection", (socket) => {
        socket.on("message", (data: Buffer) => {
          bodies.push(data.toString("utf8"));
          socket.send(JSON.stringify(completion("resp_reported")));
        });
      });
      await once(server, "listening");
      vi.stubGlobal("WebSocket", WebSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          bodies.push("sse");
          return completedSseResponse();
        }),
      );
      const options: SimpleStreamOptions = {
        apiKey: runtimeToken,
        transport,
        onPayload: (payload) => ({
          ...(payload as object),
          input: [{ role: "user", content: [{ type: "input_text", text: "sent" }] }],
          metadata: { note: "not input" },
        }),
      };
      const reported: unknown[] = [];
      modelRequestBodyState(options).onDispatch = (read) => reported.push(read?.());
      try {
        const chatgpt = transport === "sse" ? model : createLoopbackModel(server);
        const result = await streamSimpleOpenAICodexResponses(chatgpt, context, options).result();
        expect(result.stopReason).toBe("stop");
        expect(bodies).toHaveLength(1);
        expect(bodies[0] === "sse").toBe(transport === "sse");
        expect(reported).toEqual([["sent"]]);
      } finally {
        await closeServer(server, server.clients);
      }
    },
  );

  it("does not reuse or clean up an authenticated socket across runtime hosts", async () => {
    const sessionId = "runtime-authority-isolation";
    const firstToken = runtimeToken;
    const secondToken = `${runtimeToken}-other`;
    const received: Array<{ authorization?: string; connectionId: number }> = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let connectionCount = 0;
    server.on("connection", (socket, request) => {
      const connectionId = ++connectionCount;
      socket.on("message", () => {
        received.push({ authorization: request.headers.authorization, connectionId });
        socket.send(JSON.stringify(completion(`resp_${connectionId}`)));
      });
    });
    await once(server, "listening");
    vi.stubGlobal("WebSocket", WebSocket);
    const loopbackModel = createLoopbackModel(server);
    const options = {
      apiKey: "opaque",
      sessionId,
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
      transport: "websocket-cached" as const,
    };
    const registry = createApiRegistry();
    registry.registerApiProvider({
      api: "openai-chatgpt-responses",
      stream: streamOpenAICodexResponses,
      streamSimple: streamOpenAICodexResponses,
    });
    const firstRuntime = createNodeLlmRuntime(registry, {
      resolveSecretSentinel: (value) => (value === "opaque" ? firstToken : value),
    });
    const secondRuntime = createNodeLlmRuntime(registry, {
      resolveSecretSentinel: (value) => (value === "opaque" ? secondToken : value),
    });

    try {
      await firstRuntime.stream(loopbackModel, context, options).result();
      await secondRuntime.stream(loopbackModel, context, options).result();
      firstRuntime.cleanupSessionResources(sessionId);
      await secondRuntime.stream(loopbackModel, context, options).result();
      closeOpenAICodexWebSocketSessions(sessionId);
      await secondRuntime.stream(loopbackModel, context, options).result();
      await firstRuntime.stream(loopbackModel, context, options).result();

      expect(received).toEqual([
        { authorization: `Bearer ${firstToken}`, connectionId: 1 },
        { authorization: `Bearer ${secondToken}`, connectionId: 2 },
        { authorization: `Bearer ${secondToken}`, connectionId: 2 },
        { authorization: `Bearer ${secondToken}`, connectionId: 3 },
        { authorization: `Bearer ${firstToken}`, connectionId: 4 },
      ]);
    } finally {
      firstRuntime.cleanupSessionResources(sessionId);
      secondRuntime.cleanupSessionResources(sessionId);
      await closeServer(server, server.clients);
    }
  });

  it("keeps default-host socket state reachable when replaced during payload construction", async () => {
    const sessionId = "default-host-replacement";
    const receivedConnectionIds: number[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let connectionId = 0;
    server.on("connection", (socket) => {
      const id = ++connectionId;
      socket.on("message", () => {
        receivedConnectionIds.push(id);
        socket.send(JSON.stringify(completion("resp_default")));
      });
    });
    await once(server, "listening");
    vi.stubGlobal("WebSocket", WebSocket);
    const closeSpy = vi.spyOn(WebSocket.prototype, "close");
    const loopbackModel = createLoopbackModel(server);

    try {
      configureAiTransportHost({ resolveSecretSentinel: () => runtimeToken });
      const firstHost = getDefaultAiTransportHost();
      await streamOpenAICodexResponses(loopbackModel, context, {
        apiKey: "opaque",
        sessionId,
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
        transport: "websocket-cached",
        onPayload: (body) => {
          configureAiTransportHost({ resolveSecretSentinel: () => runtimeToken });
          return body;
        },
      }).result();
      await streamOpenAICodexResponses(loopbackModel, context, {
        apiKey: "opaque",
        sessionId,
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
        transport: "websocket-cached",
      }).result();

      cleanupSessionResources(sessionId, firstHost);
      await streamOpenAICodexResponses(loopbackModel, context, {
        apiKey: "opaque",
        sessionId,
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
        transport: "websocket-cached",
      }).result();

      expect(closeSpy).toHaveBeenCalledWith(1000, "debug_close");
      expect(receivedConnectionIds).toEqual([1, 2, 2]);
    } finally {
      closeOpenAICodexWebSocketSessions(sessionId);
      await closeServer(server, server.clients);
    }
  });

  it.each(["auto", "websocket-cached"] as const)(
    "retains the managed fetch and credentials across host replacement for %s transport",
    async (transport) => {
      const firstToken = runtimeToken;
      let firstRequestHeaders: HeadersInit | undefined;
      const firstFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        firstRequestHeaders = init?.headers;
        return completedSseResponse("resp_first");
      });
      const secondFetch = vi.fn(async () => completedSseResponse("resp_second"));
      const host = createAiTransportHost({
        buildModelFetch: () => firstFetch,
        requiresManagedTransport: () => true,
        resolveSecretSentinel: (value) => (value === "opaque" ? firstToken : value),
      });
      const replacementHost = createAiTransportHost({
        buildModelFetch: () => secondFetch,
        requiresManagedTransport: () => true,
      });
      configureAiTransportHost(transport === "auto" ? host : replacementHost);
      const WebSocketFixture = vi.fn(() => {
        throw new Error("managed transport must not open a WebSocket");
      });
      vi.stubGlobal("WebSocket", WebSocketFixture);

      const request = () =>
        streamOpenAICodexResponses(model, context, {
          apiKey: "opaque",
          sessionId: `managed-${transport}`,
          transport,
          onPayload: (body) => {
            configureAiTransportHost(replacementHost);
            return body;
          },
        }).result();
      const result = await (transport === "auto"
        ? request()
        : runWithAiTransportHost(host, request));

      expect(result.stopReason).toBe("stop");
      expect(firstFetch).toHaveBeenCalledOnce();
      expect(secondFetch).not.toHaveBeenCalled();
      expect(new Headers(firstRequestHeaders).get("authorization")).toBe(`Bearer ${firstToken}`);
      expect(WebSocketFixture).not.toHaveBeenCalled();
    },
  );

  it("falls back to SSE when a relative auto endpoint cannot form a WebSocket URL", async () => {
    const fetchMock = vi.fn(async () => completedSseResponse("resp_relative"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await streamOpenAICodexResponses(
      { ...model, baseUrl: "/backend-api" },
      context,
      { apiKey: runtimeToken, transport: "auto" },
    ).result();

    expect(result.stopReason).toBe("stop");
    expect(fetchMock).toHaveBeenCalledWith(
      "/backend-api/codex/responses",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
