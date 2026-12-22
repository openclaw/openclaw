// Anthropic provider tests cover stream events, tools, and message mapping.
import type { ClientOptions } from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost } from "../host.js";
import type { AssistantMessage, Context, Model, Tool } from "../types.js";
import {
  SYSTEM_PROMPT_CACHE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
} from "../utils/system-prompt-cache-boundary.js";
import { makeProviderModel } from "./provider-model.test-support.js";

const anthropicMockState = vi.hoisted(() => ({
  configs: [] as ClientOptions[],
  requestOptions: [] as unknown[],
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: vi.fn((_payload: unknown, requestOptions: unknown) => {
        anthropicMockState.requestOptions.push(requestOptions);
        throw new Error("stop after constructor");
      }),
    };

    constructor(config: ClientOptions) {
      anthropicMockState.configs.push(config);
    }
  },
}));

import { collectEventTypes } from "../transports/openai-stream-cases.test-support.js";
import { createZeroUsage } from "../usage.test-support.js";
import {
  anthropicTerminalFallbackCases,
  anthropicTerminalFallbackRequestedModel,
  createAnthropicTerminalFallbackEvents,
} from "./anthropic-server-fallback.test-support.js";
import { streamAnthropic, streamSimpleAnthropic } from "./anthropic.js";

function user(
  content: Extract<Context["messages"][number], { role: "user" }>["content"],
  timestamp = 0,
): Extract<Context["messages"][number], { role: "user" }> {
  return { role: "user", content, timestamp };
}
function conversation(...messages: Context["messages"]): Context {
  return { messages };
}
function thinking(
  text: string,
  thinkingSignature: string,
): Extract<AssistantMessage["content"][number], { type: "thinking" }> {
  return { type: "thinking", thinking: text, thinkingSignature };
}

function createSseResponse(events: Record<string, unknown>[] = []): Response {
  const body = events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function createAnthropicSseClient(events: Record<string, unknown>[] | string) {
  return {
    messages: {
      create: vi.fn(() => ({
        asResponse: () =>
          Promise.resolve(
            typeof events === "string"
              ? new Response(events, { headers: { "content-type": "text/event-stream" } })
              : createSseResponse(events),
          ),
      })),
    },
  };
}

function startStream(
  client: ReturnType<typeof createAnthropicSseClient>,
  model: Partial<Model<"anthropic-messages">> = {},
  context: Context = { messages: [user("hello")] },
  options: NonNullable<Parameters<typeof streamAnthropic>[2]> = {},
) {
  return streamAnthropic(makeAnthropicModel(model), context, {
    apiKey: "sk-ant-provider",
    client: client as never,
    ...options,
  });
}
async function consumeStream(stream: ReturnType<typeof streamAnthropic>) {
  const eventTypes = await collectEventTypes(stream);
  return { eventTypes, result: await stream.result() };
}

function wireUsage(input: number, output: number, cacheRead: number, cacheWrite: number | null) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

function messageStart(usage: Record<string, unknown>, model?: string) {
  return { type: "message_start", message: { id: "msg_test", model, usage } };
}
function blockStart(index: number, content_block: Record<string, unknown>) {
  return { type: "content_block_start", index, content_block };
}
function blockDelta(index: number, delta: Record<string, unknown>) {
  return { type: "content_block_delta", index, delta };
}
function blockStop(index: number) {
  return { type: "content_block_stop", index };
}
function messageDelta(delta: Record<string, unknown>, usage?: Record<string, unknown>) {
  return { type: "message_delta", delta, usage };
}

function messageEnd(usage: Record<string, unknown>, stop_reason = "end_turn") {
  return [messageDelta({ stop_reason }, usage), { type: "message_stop" }];
}

function textBlock(index: number, text: string) {
  return [
    blockStart(index, { type: "text", text: "" }),
    blockDelta(index, { type: "text_delta", text }),
    blockStop(index),
  ];
}

function makeAnthropicModel(overrides: Partial<Model<"anthropic-messages">> = {}) {
  return makeProviderModel("anthropic-messages", "anthropic", "claude-sonnet-4-6", {
    name: "Claude Sonnet 4.6",
    baseUrl: "https://api.anthropic.com",
    contextWindow: 200_000,
    maxTokens: 4096,
    ...overrides,
  });
}

function makeAnthropicAssistantMessage(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    provider: "anthropic",
    api: "anthropic-messages",
    model: "claude-sonnet-4-6",
    stopReason: "stop",
    timestamp: 0,
    usage: createZeroUsage(),
    content,
    ...overrides,
  };
}

type ToolResultContent = Extract<Context["messages"][number], { role: "toolResult" }>["content"];
function toolContext(content: ToolResultContent, isError = false, provider = "anthropic"): Context {
  return {
    messages: [
      makeAnthropicAssistantMessage(
        [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
        {
          provider,
          stopReason: "toolUse",
        },
      ),
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "lookup",
        content,
        isError,
        timestamp: 0,
      },
    ],
  };
}
function wireMessages(payload: Record<string, unknown>) {
  return payload.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
}
function assistantContent(payload: Record<string, unknown>) {
  return wireMessages(payload).find((message) => message.role === "assistant")?.content;
}
function getToolResult(payload: Record<string, unknown>) {
  const result = wireMessages(payload)
    .find((message) => message.role === "user")
    ?.content.find((block) => block.type === "tool_result");
  if (!result) {
    throw new Error("Expected an Anthropic tool result");
  }
  return result;
}

type PayloadCaptureOptions = {
  injectPayload?: Record<string, unknown>;
  stopBeforeNetwork?: boolean;
};
type SimpleAnthropicTestOptions = PayloadCaptureOptions &
  Omit<NonNullable<Parameters<typeof streamSimpleAnthropic>[2]>, "onPayload"> & {
    mode?: "simple";
  };
type RawAnthropicTestOptions = PayloadCaptureOptions &
  Omit<NonNullable<Parameters<typeof streamAnthropic>[2]>, "onPayload"> & { mode: "raw" };

async function captureSimpleAnthropicPayload(
  model: Partial<Model<"anthropic-messages">>,
  options: SimpleAnthropicTestOptions | RawAnthropicTestOptions = {},
  context: Context = { messages: [user("hello")] },
) {
  const { injectPayload, stopBeforeNetwork, mode, ...streamOptions } = options;
  let capturedPayload: unknown;
  const requestOptions = {
    apiKey: "sk-ant-provider",
    ...streamOptions,
    onPayload: (payload: unknown) => {
      capturedPayload = injectPayload
        ? { ...(payload as Record<string, unknown>), ...injectPayload }
        : payload;
      if (stopBeforeNetwork) {
        throw new Error("stop before network");
      }
      return capturedPayload;
    },
  };
  const resolvedModel = makeAnthropicModel(model);
  const stream =
    mode === "raw"
      ? streamAnthropic(resolvedModel, context, requestOptions)
      : streamSimpleAnthropic(resolvedModel, context, requestOptions);
  const result = await stream.result();
  return { payload: capturedPayload as Record<string, unknown>, result };
}

describe("Anthropic provider", () => {
  beforeEach(() => {
    anthropicMockState.configs = [];
    anthropicMockState.requestOptions = [];
  });

  afterEach(() => {
    configureAiTransportHost({});
  });

  it.each([false, true])("keeps auth with host fetch=%s", async (managedFetch) => {
    const hostFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 500 }));
    configureAiTransportHost({ buildModelFetch: () => (managedFetch ? hostFetch : undefined) });
    await streamAnthropic(
      makeAnthropicModel({
        provider: "cloudflare-ai-gateway",
        baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic/v1/messages",
        headers: { "cf-aig-authorization": "Bearer gateway-token" },
      }),
      conversation(user("hello", 1)),
      { apiKey: "sk-ant-provider" },
    ).result();
    expect(anthropicMockState.configs).toHaveLength(1);
    expect(anthropicMockState.configs[0]).toMatchObject({
      apiKey: "sk-ant-provider",
      authToken: null,
      fetch: managedFetch ? expect.any(Function) : undefined,
      defaultHeaders: { "cf-aig-authorization": "Bearer gateway-token" },
    });
    expect(anthropicMockState.configs[0]).not.toHaveProperty("defaultHeaders.x-api-key");
    const input = "https://provider.invalid";
    const init = { method: "POST", body: '{"text":"🦞"}' };
    if (managedFetch) {
      await anthropicMockState.configs[0]?.fetch?.(input, init);
      expect(hostFetch).toHaveBeenCalledWith(input, init);
    }
  });
  it("keeps sentinel-backed Foundry headers on bearer routing", async () => {
    const sentinel = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    configureAiTransportHost({
      buildModelFetch: () => async () => new Response(null, { status: 500 }),
      resolveSecretSentinel: (value) => value.replaceAll(sentinel, "Bearer entra-access-token"),
    });
    await streamAnthropic(
      makeAnthropicModel({
        provider: "microsoft-foundry",
        baseUrl: "https://example.services.ai.azure.com/anthropic",
        headers: { Authorization: sentinel },
      }),
      conversation(user("hello", 1)),
      { apiKey: sentinel },
    ).result();
    expect(anthropicMockState.configs).toHaveLength(1);
    expect(anthropicMockState.configs[0]).toMatchObject({ apiKey: null, authToken: sentinel });
  });

  it("sends the OpenCode session header with long cache retention", async () => {
    streamAnthropic(
      makeAnthropicModel({ baseUrl: "https://opencode.ai/zen/go" }),
      conversation(user("hello", 1)),
      { apiKey: "sk-ant-provider", sessionId: "session-123", cacheRetention: "long" },
    );
    await vi.waitFor(() => expect(anthropicMockState.configs).toHaveLength(1));
    const config = anthropicMockState.configs[0] as {
      defaultHeaders?: Record<string, string | null>;
    };
    expect(
      Object.fromEntries(
        Object.entries(config.defaultHeaders ?? {}).filter(
          ([key]) => key.startsWith("x-") || key === "session_id",
        ),
      ),
    ).toEqual({ "x-opencode-session": "session-123" });
  });

  it.each(anthropicTerminalFallbackCases)("terminal fallback: $name", async (testCase) => {
    const client = createAnthropicSseClient(createAnthropicTerminalFallbackEvents(testCase));
    const result = await startStream(client, anthropicTerminalFallbackRequestedModel).result();
    const fallback = testCase.fallback;
    const failed = Boolean(testCase.failure);

    expect(result.model).toBe("claude-fable-5");
    expect(result.stopReason).toBe(failed ? "error" : "toolUse");
    expect(result.responseModel).toBe(testCase.unknown ? "claude-future-9" : "claude-opus-4-8");
    expect
      .soft(result.diagnostics?.filter(({ type }) => type === "provider_fallback") ?? [])
      .toEqual(
        fallback
          ? [
              expect.objectContaining({
                details: {
                  provider: "anthropic",
                  fromModel: "claude-fable-5",
                  toModel: testCase.model,
                },
              }),
            ]
          : [],
      );
    if (failed) {
      expect(result.errorMessage).toContain(
        testCase.failure === "incomplete" ? "before message_stop" : "synthetic stream failure",
      );
      expect(result.usage.cost.total).toBeCloseTo(0.000552, 10);
      return;
    }
    expect(result.content.map(({ type }) => type)).toEqual(["thinking", "text", "toolCall"]);
    expect(result.usage).toMatchObject({ input: 5, output: 9, cacheRead: 2, cacheWrite: 4 });
    expect(result.usage.cost.total).toBeCloseTo(
      fallback && !testCase.unknown ? 0.000276 : 0.000552,
      10,
    );
    expect(result.usage.cost).not.toHaveProperty("totalOrigin");
  });

  it("includes compaction iterations in billed usage while keeping final context usage", async () => {
    const client = createAnthropicSseClient([
      messageStart(wireUsage(12, 0, 120_000, null), "claude-sonnet-4-6"),
      blockStart(0, { type: "text", text: "" }),
      blockDelta(0, { type: "text_delta", text: "Done." }),
      blockStop(0),
      messageDelta(
        { stop_reason: "end_turn" },
        {
          ...wireUsage(12, 15_104, 819_661, 93_130),
          iterations: [
            {
              type: "compaction",
              input_tokens: 12,
              output_tokens: 1_000,
              cache_read_input_tokens: 819_661,
              cache_creation_input_tokens: 93_130,
            },
            {
              type: "message",
              input_tokens: 12,
              output_tokens: 15_104,
              cache_read_input_tokens: 148_862,
              cache_creation_input_tokens: 0,
            },
          ],
        },
      ),
      { type: "message_stop" },
    ]);

    const result = await startStream(client, {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    }).result();

    expect(result.usage).toMatchObject({
      input: 24,
      output: 16_104,
      cacheRead: 968_523,
      cacheWrite: 93_130,
      contextUsage: {
        state: "available",
        promptTokens: 148_874,
        totalTokens: 163_978,
      },
      totalTokens: 1_077_781,
    });
    expect(result.usage.cost.total).toBeCloseTo(1.469044, 6);
  });

  it("captures streamed Anthropic compaction deltas and replays final opaque metadata", async () => {
    const firstClient = createAnthropicSseClient([
      messageStart({ input_tokens: 50_001, output_tokens: 0 }, "claude-sonnet-4-6"),
      blockStart(0, {
        type: "compaction",
        content: null,
        encrypted_content: "opaque-initial-compaction",
      }),
      blockDelta(0, {
        type: "compaction_delta",
        content: "summary ",
        encrypted_content: "opaque-partial-compaction",
      }),
      blockDelta(0, {
        type: "compaction_delta",
        content: "checkpoint",
        encrypted_content: null,
      }),
      blockStop(0),
      ...textBlock(1, "Done."),
      ...messageEnd({ input_tokens: 1, output_tokens: 1 }, "compaction"),
    ]);
    const replayOptions = {
      anthropicServerCompaction: true,
      authProfileId: "anthropic:work",
      sessionId: "session-1",
    } as const;
    const firstUser = { role: "user" as const, content: "old question", timestamp: 0 };
    const first = await startStream(firstClient, {}, conversation(firstUser), {
      ...replayOptions,
    }).result();

    expect(first.stopReason).toBe("stop");
    expect(first.providerReplay).toMatchObject({
      type: "anthropic-compaction",
      data: "summary checkpoint",
      replayIndex: 0,
    });

    const secondClient = createAnthropicSseClient([
      messageStart({ input_tokens: 1 }, "claude-sonnet-4-6"),
      ...messageEnd({ input_tokens: 1, output_tokens: 1 }),
    ]);
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Verify persisted provider replay after JSON transcript reload.
    const savedMessages: Context["messages"] = JSON.parse(
      JSON.stringify([firstUser, first, user("new question", 2)]),
    );
    const { payload: replayPayload } = await captureSimpleAnthropicPayload(
      {},
      { mode: "raw", ...replayOptions, client: secondClient as never },
      { messages: savedMessages },
    );

    const replayMessages = replayPayload?.messages as Array<Record<string, unknown>>;
    expect(replayMessages.map((message) => message.role)).toEqual(["assistant", "user"]);
    expect(replayMessages[0]?.content).toEqual([
      {
        type: "compaction",
        content: "summary checkpoint",
        encrypted_content: null,
      },
      { type: "text", text: "Done." },
    ]);
  });

  it.each([
    {
      name: "keeps final context unavailable for a malformed final iteration",
      initial: wireUsage(12, 0, 120_000, 0),
      final: {
        ...wireUsage(12, 15_104, 819_661, 93_130),
        iterations: [
          { type: "message", ...wireUsage(12, 15_104, 148_862, 0), input_tokens: "malformed" },
        ],
      },
      expectedUsage: { totalTokens: 927_907 },
      contextUsage: { state: "unavailable" },
    },
    {
      name: "settles complete final usage after zero message-start placeholders",
      initial: wireUsage(0, 0, 0, 0),
      final: wireUsage(12, 15_104, 148_862, 0),
      expectedUsage: { totalTokens: 163_978 },
      contextUsage: { state: "available", promptTokens: 148_874, totalTokens: 163_978 },
    },
    {
      name: "preserves valid initial billing buckets when a sibling is malformed",
      initial: { ...wireUsage(12, 0, 0, 500), cache_read_input_tokens: "malformed" },
      final: { input_tokens: 12, output_tokens: 15_104, cache_creation_input_tokens: null },
      expectedUsage: {
        input: 12,
        output: 15_104,
        cacheRead: 0,
        cacheWrite: 500,
        totalTokens: 15_616,
      },
      contextUsage: { state: "unavailable" },
    },
  ])("$name", async ({ initial, final, expectedUsage, contextUsage }) => {
    const client = createAnthropicSseClient([
      messageStart(initial, "claude-fable-5"),
      ...messageEnd(final),
    ]);
    const result = await startStream(client, {
      id: "claude-fable-5",
      name: "Claude Fable 5",
    }).result();
    expect(result.usage).toMatchObject(expectedUsage);
    expect(result.usage.contextUsage).toEqual(contextUsage);
  });

  it.each([1_000_000, null])(
    "prices reported 1-hour cache writes at twice the input rate with aggregate %s",
    async (aggregate) => {
      const client = createAnthropicSseClient([
        messageStart(
          {
            ...wireUsage(100, 0, 0, aggregate),
            cache_creation: {
              ephemeral_5m_input_tokens: 600_000,
              ephemeral_1h_input_tokens: 400_000,
            },
          },
          "claude-sonnet-4-6",
        ),
        ...messageEnd({ output_tokens: 5 }),
      ]);

      const result = await startStream(client, {
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      }).result();

      expect(result.usage).toMatchObject({
        cacheWrite: 1_000_000,
        cacheWrite1h: 400_000,
        cacheWrite5m: 600_000,
      });
      expect(result.usage.contextUsage).toEqual({
        state: "available",
        promptTokens: 1_000_100,
        totalTokens: 1_000_105,
      });
      expect(result.usage.cost.cacheWrite).toBeCloseTo(7.75, 10);
    },
  );

  it("pins Anthropic SDK retries to zero", async () => {
    const model = makeAnthropicModel();
    await streamAnthropic(model, conversation(user("hello"))).result();

    expect(anthropicMockState.requestOptions).toEqual([expect.objectContaining({ maxRetries: 0 })]);
    expect(anthropicMockState.configs.at(-1)).toMatchObject({ maxRetries: 0 });
  });

  it.each([
    { allowEmptySignature: undefined, expectedType: "text", expectedSignature: undefined },
    { allowEmptySignature: true, expectedType: "thinking", expectedSignature: "" },
  ])(
    "replays empty thinking signatures as $expectedType",
    async ({ allowEmptySignature, expectedType, expectedSignature }) => {
      const { payload } = await captureSimpleAnthropicPayload(
        allowEmptySignature === undefined ? {} : { compat: { allowEmptySignature } },
        { mode: "raw", thinkingEnabled: true },
        conversation(
          user("first"),
          makeAnthropicAssistantMessage([thinking("private analysis", " ")]),
          user("second"),
        ),
      );
      const [block] = assistantContent(payload) ?? [];
      expect(block).toMatchObject({ type: expectedType });
      expect(block?.signature).toBe(expectedSignature);
    },
  );

  it("preserves provider-signed Anthropic thinking and drops reasoning_content placeholders", async () => {
    const highSurrogate = String.fromCharCode(0xd83d);
    const signedThinking = `keep${highSurrogate}signed`;
    const { payload } = await captureSimpleAnthropicPayload(
      { id: "claude-fable-5" },
      { mode: "raw", stopBeforeNetwork: true },
      conversation(
        user("hello"),
        makeAnthropicAssistantMessage(
          [
            thinking(signedThinking, "sig_1"),
            thinking("", "sig_omitted"),
            thinking(`sanitize${highSurrogate}synthetic`, "reasoning_content"),
          ],
          { model: "claude-fable-5" },
        ),
        user("again"),
      ),
    );
    expect(JSON.stringify(assistantContent(payload))).not.toContain("reasoning_content");
    expect(assistantContent(payload)).toEqual([
      {
        type: "thinking",
        thinking: signedThinking,
        signature: "sig_1",
      },
      {
        type: "thinking",
        thinking: "",
        signature: "sig_omitted",
      },
    ]);
  });

  it("resolves explicit output requests without a model output limit", async () => {
    const model = makeAnthropicModel({
      id: "claude-opus-4-5",
      name: "Claude Opus 4.5",
      contextWindow: 4_000,
      maxTokens: undefined,
    });
    const { payload: capturedPayload } = await captureSimpleAnthropicPayload(model, {
      apiKey: "test-api-key",
      maxTokens: 5_000,
      reasoning: "off",
      stopBeforeNetwork: true,
    });

    expect(capturedPayload.max_tokens).toBe(5_000);
  });

  it("restores the caller output cap when thinking cannot fit the model limit", async () => {
    const model = makeAnthropicModel({
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      contextWindow: 4_000,
      maxTokens: 500,
    });
    const { payload: capturedPayload } = await captureSimpleAnthropicPayload(model, {
      apiKey: "test-api-key",
      maxTokens: 32,
      reasoning: "low",
      stopBeforeNetwork: true,
    });

    expect(capturedPayload.max_tokens).toBe(32);
    expect(capturedPayload.thinking).toEqual({ type: "disabled" });
  });

  it("keeps non-vision image downgrade behavior without invoking normalization", async () => {
    configureAiTransportHost({
      normalizeAnthropicInlineContentBlocks: async () => {
        throw new Error("non-vision images should be downgraded before normalization");
      },
    });
    const { payload: capturedPayload, result } = await captureSimpleAnthropicPayload(
      { input: ["text"] },
      { mode: "raw", apiKey: "test-api-key", stopBeforeNetwork: true },
      conversation(
        user([
          { type: "text", text: "look" },
          { type: "image", mimeType: "image/heic", data: "not-base64" },
        ]),
      ),
    );

    expect(result.stopReason).toBe("error");
    const [userMessage] = (capturedPayload as { messages: [Record<string, unknown>] }).messages;
    expect(userMessage.content).toMatchObject([
      { type: "text", text: "look" },
      { type: "text", text: "(image omitted: model does not support images)" },
    ]);
  });

  it("does not emit Anthropic image blocks or placeholders for payload-less tool media", async () => {
    const { payload: capturedPayload } = await captureSimpleAnthropicPayload(
      { input: ["text", "image"] },
      { mode: "raw", apiKey: "fixture", stopBeforeNetwork: true },
      toolContext([{ type: "image", data: "", mimeType: "image/png" }], false),
    );

    const toolResult = getToolResult(capturedPayload);
    expect(toolResult?.content).toBe("");
    expect(JSON.stringify(toolResult)).not.toContain('"source"');
    expect(JSON.stringify(toolResult)).not.toContain("see attached image");
  });

  it("replaces invalid-surrogate-only error tool results with non-empty content", async () => {
    const { payload: capturedPayload } = await captureSimpleAnthropicPayload(
      { provider: "github-copilot" },
      { mode: "raw", apiKey: "copilot-token", stopBeforeNetwork: true },
      toolContext([{ type: "text", text: String.fromCharCode(0xd83d) }], true, "github-copilot"),
    );

    expect(getToolResult(capturedPayload)).toMatchObject({
      content: "[tool error with no output]",
      is_error: true,
    });
  });

  it("surfaces structured Mythos streaming refusals for Anthropic Vertex", async () => {
    const client = createAnthropicSseClient([
      messageStart({ input_tokens: 3, output_tokens: 0 }),
      ...textBlock(0, "discard this partial output"),
      messageDelta(
        {
          stop_reason: "refusal",
          stop_details: {
            type: "refusal",
            category: "cyber",
            explanation: "This request is not allowed.",
          },
        },
        { input_tokens: 3, output_tokens: 2 },
      ),
      { type: "message_stop" },
    ]);

    const stream = startStream(client, {
      id: "claude-mythos-5",
      name: "Claude Mythos 5",
      provider: "anthropic-vertex",
    });
    const eventTypes = await collectEventTypes(stream);
    const result = await stream.result();

    expect(eventTypes).toEqual(["error"]);
    expect(result.stopReason).toBe("error");
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toBe(
      "Anthropic refusal (category: cyber): This request is not allowed.",
    );
    expect(result.usage).toMatchObject({ input: 3, output: 2 });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        type: "provider_refusal",
        details: {
          provider: "anthropic-vertex",
          category: "cyber",
          explanation: "This request is not allowed.",
        },
      }),
    ]);
  });

  it.each([
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
    {
      id: "claude-opus-5-5",
      name: "Opus 5.5 with model betas",
      headers: { "Anthropic-Beta": "files-api-2025-04-14" },
      customBeta: true,
    },
  ])(
    "sends default server-side fallback params for direct $name API-key requests",
    async ({ customBeta, ...model }) => {
      const { payload: capturedPayload } = await captureSimpleAnthropicPayload(model, {
        mode: "raw",
      });

      expect((capturedPayload as { fallbacks?: unknown }).fallbacks).toBe("default");
      const requestOptions = anthropicMockState.requestOptions[0] as {
        headers?: Record<string, string>;
      };
      const betas = requestOptions.headers?.["anthropic-beta"]?.split(",");
      expect(betas).toContain("server-side-fallback-2026-07-01");
      if (customBeta) {
        expect(betas).toContain("files-api-2025-04-14");
      }
    },
  );

  it("withholds pre-fallback thinking and tool events until the replacement completes", async () => {
    const client = createAnthropicSseClient([
      messageStart({ input_tokens: 5, output_tokens: 0 }, "claude-fable-5"),
      blockStart(0, { type: "thinking", thinking: "" }),
      blockDelta(0, { type: "thinking_delta", thinking: "pre-boundary reasoning" }),
      blockStop(0),
      ...textBlock(1, "partial "),
      blockStart(2, { type: "tool_use", id: "call_1", name: "lookup", input: {} }),
      blockStop(2),
      blockStart(3, {
        type: "fallback",
        from: { model: "claude-fable-5" },
        to: { model: "claude-opus-4-8" },
      }),
      blockStop(3),
      ...textBlock(4, "continued"),
      ...messageEnd({ input_tokens: 5, output_tokens: 9 }),
    ]);

    const stream = startStream(client, {
      id: "claude-fable-5",
      name: "Claude Fable 5",
      cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    });
    const { eventTypes, result } = await consumeStream(stream);

    // Pre-boundary thinking/tool blocks must not replay or execute; text is
    // the continuation prefix the fallback model built on.
    expect(result.stopReason).toBe("stop");
    expect(eventTypes).not.toContain("thinking_start");
    expect(eventTypes).not.toContain("toolcall_start");
    expect(eventTypes.filter((type) => type === "start")).toHaveLength(1);
  });

  it("routes interleaved active content blocks by their event indexes", async () => {
    const client = createAnthropicSseClient([
      messageStart({ input_tokens: 1, output_tokens: 0 }),
      blockStart(0, { type: "text" }),
      blockStart(1, { type: "text" }),
      blockDelta(1, { type: "text_delta", text: "second" }),
      blockDelta(0, { type: "text_delta", text: "first" }),
      blockStop(1),
      blockStop(0),
      ...messageEnd({ input_tokens: 1, output_tokens: 2 }),
    ]);

    const result = await startStream(client).result();

    expect(result.content).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
  });

  it("uses a complete tool input seeded at block start when no deltas arrive", async () => {
    const client = createAnthropicSseClient([
      messageStart({ input_tokens: 1, output_tokens: 0 }),
      blockStart(0, {
        type: "tool_use",
        id: "call_seeded",
        name: "read",
        input: { path: "README.md" },
      }),
      blockStop(0),
      ...messageEnd({ input_tokens: 1, output_tokens: 1 }, "tool_use"),
    ]);

    const result = await startStream(client).result();

    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", arguments: { path: "README.md" } }),
    );
  });

  it("terminates the stream when the thrown error is a circular structure", async () => {
    // Socket/HTTP layers raise self-referential error objects; a bare
    // JSON.stringify in stream teardown throws and strands the run (#106568).
    const circular: Record<string, unknown> = { code: "ECONNRESET" };
    circular.self = circular;
    // Transport layers reject with plain objects, not Error instances, which is
    // what sends the formatter down the JSON.stringify branch.
    const asResponse = vi.fn().mockRejectedValue(circular);
    const client = {
      messages: {
        create: vi.fn(() => ({ asResponse })),
      },
    };
    const stream = startStream(client, { id: "claude-fable-5", name: "Claude Fable 5" });
    const { eventTypes, result } = await consumeStream(stream);

    expect(eventTypes).toEqual(["error"]);
    expect(result.stopReason).toBe("error");
    // Keep salient transport fields while replacing the cycle, so the terminal
    // diagnostic remains actionable without stranding the stream.
    expect(result.errorMessage).toBe('{"code":"ECONNRESET","self":"[Circular]"}');
  });

  it("strips Fable thinking when replay targets Anthropic Vertex", async () => {
    const { payload } = await captureSimpleAnthropicPayload(
      { provider: "anthropic-vertex", id: "claude-opus-4-8", name: "Claude Opus 4.8" },
      { mode: "raw", apiKey: "vertex-token" },
      conversation(
        user("hello"),
        makeAnthropicAssistantMessage(
          [
            thinking("model-bound thought", "sig_model_bound"),
            { type: "text", text: "visible answer" },
          ],
          { model: "claude-fable-5" },
        ),
        user("continue"),
      ),
    );
    const assistant = wireMessages(payload).find((message) => message.role === "assistant");
    expect(assistant?.content).toEqual([{ type: "text", text: "visible answer" }]);
    expect(JSON.stringify(assistant)).not.toContain("sig_model_bound");
  });

  it("normalizes adaptive requests and post-hook sampling for canonical deployment aliases", async () => {
    const { payload } = await captureSimpleAnthropicPayload(
      {
        id: "prod-opus",
        name: "Production Claude",
        provider: "microsoft-foundry",
        params: { canonicalModelId: "claude-opus-5" },
        reasoning: false,
        baseUrl: "https://example.services.ai.azure.com/anthropic",
        maxTokens: 128_000,
      },
      {
        temperature: 0.2,
        injectPayload: { temperature: 0.2, service_tier: "auto", top_p: 0.9, top_k: 40 },
      },
      conversation(
        user("hello"),
        makeAnthropicAssistantMessage([{ type: "text", text: "prefill" }]),
      ),
    );
    expect(payload).toMatchObject({
      messages: [{ role: "user" }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    for (const key of ["temperature", "top_p", "top_k", "service_tier"]) {
      expect(payload).not.toHaveProperty(key);
    }
  });
  it("normalizes a sub-minimum raw manual thinking budget", async () => {
    const model = makeAnthropicModel({
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      maxTokens: 8192,
    });
    const { payload: capturedPayload } = await captureSimpleAnthropicPayload(
      model,
      {
        mode: "raw",
        maxTokens: 8192,
        temperature: 0.2,
        thinkingEnabled: true,
        thinkingBudgetTokens: 512,
        toolChoice: "any",
        stopBeforeNetwork: true,
      },
      {
        messages: [user("hello")],
        tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object" } }],
      },
    );

    expect(capturedPayload).toMatchObject({
      thinking: { type: "disabled" },
      temperature: 0.2,
      tool_choice: { type: "any" },
    });
  });

  it("honors provider effort restrictions for Claude Fable 5", async () => {
    const { payload } = await captureSimpleAnthropicPayload(
      {
        id: "claude-fable-5",
        name: "Claude Fable 5",
        provider: "github-copilot",
        reasoning: false,
        thinkingLevelMap: { xhigh: null, max: null },
      },
      { apiKey: "copilot-token", reasoning: "xhigh" },
    );
    expect(payload).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
  });

  it("forwards simple stop sequences to Anthropic stop_sequences", async () => {
    const { payload, result } = await captureSimpleAnthropicPayload(
      {},
      { stop: ["STOP"], stopBeforeNetwork: true },
    );
    expect(result.stopReason).toBe("error");
    expect(payload.stop_sequences).toEqual(["STOP"]);
  });

  it("keeps Anthropic wire tool bytes and their cache breakpoint stable across discovery orders", async () => {
    const tools = [
      {
        name: "zeta_lookup",
        description: "Look up the last value",
        parameters: { type: "object", properties: { value: { type: "string" } } },
      },
      {
        name: "alpha_lookup",
        description: "Look up the first value",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    ] as Tool[];
    const captureTools = async (orderedTools: Tool[]) => {
      const { payload: capturedPayload } = await captureSimpleAnthropicPayload(
        {},
        { stopBeforeNetwork: true },
        {
          systemPrompt: "stable system",
          messages: [user("hello")],
          tools: orderedTools,
        },
      );
      return (capturedPayload as { tools: unknown[] }).tools;
    };

    const first = await captureTools(tools);
    const reversed = await captureTools(tools.toReversed());

    expect(reversed).toEqual(first);
    expect(first).toEqual([
      expect.objectContaining({ name: "alpha_lookup" }),
      expect.objectContaining({
        name: "zeta_lookup",
        cache_control: { type: "ephemeral" },
      }),
    ]);
    expect(first[0]).not.toHaveProperty("cache_control");
  });

  it("checkpoints the system text before the Runtime facts only on a session's opening request", async () => {
    const systemPrompt = (session: string) =>
      `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Reactions guidance${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY}Runtime: session=${session}${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}`;
    const capture = async (session: string, messages: Context["messages"]) =>
      (
        await captureSimpleAnthropicPayload(
          {},
          { stopBeforeNetwork: true },
          { systemPrompt: systemPrompt(session), messages },
        )
      ).payload as { system: unknown[]; messages: unknown[] };
    const opening = await capture("alpha", [user("hello")]);
    expect(opening.system).toEqual([
      { type: "text", text: "Stable prefix", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\nReactions guidance", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\nRuntime: session=alpha" },
    ]);
    const shared = opening.system[1] as { text: string };
    const owned = opening.system[2] as { text: string };
    expect(shared.text + owned.text).toBe("\nReactions guidance\nRuntime: session=alpha");
    expect((opening.system as Array<{ text: string }>).map((block) => block.text).join("")).toBe(
      "Stable prefix\nReactions guidance\nRuntime: session=alpha",
    );
    const another = await capture("beta", [user("hello")]);
    expect(another.system.slice(0, 2)).toEqual(opening.system.slice(0, 2));
    expect(another.system[2]).toEqual({ type: "text", text: "\nRuntime: session=beta" });
    expect(JSON.stringify(opening.messages).split('"cache_control"')).toHaveLength(2);
    const reply = makeAnthropicAssistantMessage([{ type: "text", text: "hi" }]);
    const later = await capture("alpha", [user("hello"), reply, user("again")]);
    expect(later.system[1]).toEqual({ type: "text", text: "\nReactions guidance" });
    expect(JSON.stringify(later.messages).split('"cache_control"')).toHaveLength(3);
  });

  it("emits error without a preceding start event when SSE error arrives before message_start", async () => {
    const client = createAnthropicSseClient(
      `event: error\ndata: ${JSON.stringify({
        type: "invalid_request_error",
        message: "messages.1.content.63: Invalid signature in thinking block",
      })}\n\n`,
    );
    const stream = startStream(client, {}, conversation(user("hi")));
    const eventTypes = await collectEventTypes(stream);
    expect(eventTypes[0]).toBe("error");
    expect(eventTypes).not.toContain("start");
  });

  it("strips the internal cache boundary when Anthropic cache control is disabled", async () => {
    const { payload, result } = await captureSimpleAnthropicPayload(
      {},
      { cacheRetention: "none", stopBeforeNetwork: true },
      {
        systemPrompt: `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic suffix`,
        messages: [user("hello")],
      },
    );
    expect(result.stopReason).toBe("error");
    expect(payload.system).toEqual([{ type: "text", text: "Stable prefix\nDynamic suffix" }]);
  });
});
