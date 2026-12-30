import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { stream, type Model, type SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import {
  notifyProviderStreamOpened,
  withProviderAcceptanceObserver,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMantleAnthropicStreamFn, resolveMantleReply } from "./mantle-anthropic.runtime.js";

vi.mock("@anthropic-ai/sdk", { spy: true });
vi.mock("openclaw/plugin-sdk/llm", { spy: true });
afterEach(() => vi.resetAllMocks());

function createTestModel(overrides: Partial<Model> = {}): Model {
  return {
    id: "anthropic.claude-opus-4-7",
    name: "Claude Opus 4.7",
    provider: "amazon-bedrock-mantle",
    api: "anthropic-messages",
    baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1",
    headers: { "X-Test": "model-header" },
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    ...overrides,
  } as Model;
}

const streamMock = vi.mocked(stream);
const clientMock = vi.mocked(Anthropic);
function mockTransport() {
  clientMock.mockImplementation(function (options) {
    return { options } as never;
  });
}

const requireRecord = createRequireRecord("record", "expected-label-object-capitalized");

function firstStreamOptions(model: Model, context: unknown) {
  const [actualModel, actualContext, options] = streamMock.mock.calls[0] ?? [];
  expect(actualModel).toBe(model);
  expect(actualContext).toBe(context);
  return requireRecord(options, "stream options");
}

function captureStreamOptions(model: Model, options: SimpleStreamOptions = {}) {
  const context = { messages: [] };
  mockTransport();
  streamMock.mockReturnValue({ kind: "anthropic-stream" } as never);
  void createMantleAnthropicStreamFn()(model, context, {
    apiKey: "bedrock-bearer-token",
    ...options,
  });
  return firstStreamOptions(model, context);
}

function createReasoningModel(id: string, name: string, overrides: Partial<Model> = {}) {
  return createTestModel({
    id: `anthropic.${id}`,
    name,
    reasoning: true,
    params: { canonicalModelId: id },
    ...overrides,
  });
}

async function captureMessagesPayload(
  model: Model,
  options: SimpleStreamOptions,
  send = createMantleAnthropicStreamFn(),
) {
  let payload: unknown;
  const events = await send(
    model,
    { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
    {
      apiKey: "synthetic-test-key",
      ...options,
      onPayload: (request) => {
        payload = request;
        throw new Error("payload captured before network");
      },
    },
  );
  await events.result();
  return requireRecord(payload, "Mantle payload");
}

describe("createMantleAnthropicStreamFn", () => {
  it("keeps the stable system prefix independently cacheable with long retention", async () => {
    for (const suffix of ["Today: Monday", "Today: Tuesday"]) {
      let payload: unknown;
      const events = await createMantleAnthropicStreamFn()(
        createTestModel(),
        {
          systemPrompt: `Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}${suffix}`,
          messages: [{ role: "user", content: "Hello", timestamp: 0 }],
        },
        {
          apiKey: "synthetic-test-key",
          cacheRetention: "long",
          onPayload: (request) => {
            payload = request;
            throw new Error("payload captured before network");
          },
        },
      );
      await events.result();
      const request = requireRecord(payload, "Mantle payload");
      expect(JSON.stringify(request)).not.toContain("OPENCLAW_CACHE_BOUNDARY");
      expect(request.system).toEqual([
        { type: "text", text: "Stable", cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: `\n${suffix}` },
      ]);
      expect((request.system as Array<{ text: string }>).map((block) => block.text).join("")).toBe(
        `Stable\n${suffix}`,
      );
      expect(JSON.stringify(request).match(/"cache_control"/g)?.length).toBeLessThanOrEqual(4);
    }
  });

  it("uses authToken bearer auth for Mantle Anthropic requests", async () => {
    const resultStream = { kind: "anthropic-stream" };
    const model = createTestModel();
    const context = { messages: [] };
    mockTransport();
    streamMock.mockReturnValue(resultStream as never);
    const acceptanceObserver = vi.fn();
    const onResponse = vi.fn();
    const options = withProviderAcceptanceObserver(
      {
        apiKey: "bedrock-bearer-token",
        onResponse,
        headers: { "X-Caller": "caller-header" },
      },
      acceptanceObserver,
    );
    const result = createMantleAnthropicStreamFn()(model, context, options);
    expect(result).toBe(resultStream);
    const streamOptions = firstStreamOptions(model, context);
    const guardedFetch = vi.fn() as unknown as typeof globalThis.fetch;
    const createClient = streamOptions.createClient as (options: {
      fetch: typeof globalThis.fetch;
      maxRetries: 0;
    }) => unknown;
    const client = requireRecord(createClient({ fetch: guardedFetch, maxRetries: 0 }), "client");
    const clientOptions = requireRecord(clientMock.mock.calls[0]?.[0], "client options");
    expect(clientOptions).toMatchObject({
      apiKey: null,
      authToken: "bedrock-bearer-token",
      baseURL: "https://bedrock-mantle.us-east-1.api.aws/anthropic",
      fetch: guardedFetch,
      maxRetries: 0,
    });
    expect(streamOptions).not.toHaveProperty("client");
    expect(JSON.stringify(clientOptions.defaultHeaders)).toBe(
      '{"accept":"application/json","anthropic-dangerous-direct-browser-access":"true","anthropic-beta":"fine-grained-tool-streaming-2025-05-14","X-Test":"model-header","X-Caller":"caller-header"}',
    );
    expect(requireRecord(client.options, "stream client options").authToken).toBe(
      "bedrock-bearer-token",
    );
    expect(streamOptions.thinkingEnabled).toBe(false);
    expect(streamOptions.onResponse).toBe(onResponse);
    await notifyProviderStreamOpened({ options: streamOptions, cancelStream: vi.fn() });
    expect(acceptanceObserver).toHaveBeenCalledWith({ kind: "provider_stream_opened" });
  });

  it.each([
    { reasoning: "max" as const, effort: "high" },
    { reasoning: "minimal" as const, effort: "low" },
  ])("maps Mythos Preview $reasoning reasoning to $effort", ({ reasoning, effort }) => {
    const options = captureStreamOptions(
      createReasoningModel("claude-mythos-preview", "Claude Mythos Preview"),
      { reasoning },
    );
    expect(options).toMatchObject({ thinkingEnabled: true, effort });
  });

  it.each([
    { id: "opus", name: "Opus", reasoning: "max", effort: "max" },
    { id: "sonnet", name: "Sonnet", reasoning: undefined, effort: "high" },
    { id: "sonnet", name: "Sonnet", reasoning: "off", effort: "low" },
  ] as const)(
    "keeps $name 5 adaptive for reasoning=$reasoning",
    ({ id, name, reasoning, effort }) => {
      const options = captureStreamOptions(
        createReasoningModel(`claude-${id}-5`, `Claude ${name} 5`),
        { reasoning, temperature: 0.2 },
      );
      expect(options).toMatchObject({ thinkingEnabled: true, effort, maxTokens: 128_000 });
      expect(options).not.toHaveProperty("temperature");
    },
  );

  it.each(["low", "medium", "high"] as const)(
    "sends Opus 4.7 %s reasoning as native adaptive effort",
    async (reasoning) => {
      const payload = await captureMessagesPayload(
        createTestModel({ reasoning: true, params: { canonicalModelId: "claude-opus-4-7" } }),
        { reasoning, maxTokens: 1000 },
      );
      expect(payload).toMatchObject({
        max_tokens: 1000,
        thinking: { type: "adaptive" },
        output_config: { effort: reasoning },
      });
    },
  );

  it.each([
    { id: "claude-opus-5-5", reasoning: undefined, effort: "medium" },
    { id: "claude-opus-5-5", reasoning: "high", effort: "high" },
    { id: "claude-opus-5-5", reasoning: "off", effort: "medium" },
    { id: "claude-fable-5", reasoning: undefined, effort: "medium" },
    { id: "claude-fable-5", reasoning: "off", effort: "medium" },
    { id: "claude-opus-5", reasoning: "off", effort: undefined },
  ] as const)(
    "agrees with the Messages body for $id at $reasoning",
    async ({ id, reasoning, effort }) => {
      const model = createReasoningModel(id, id);
      const options = { reasoning, maxTokens: 1000, temperature: 0.2 };
      const payload = await captureMessagesPayload(model, options);
      expect(payload).toMatchObject({
        max_tokens: 1000,
        thinking: { type: effort ? "adaptive" : "disabled" },
      });
      expect(payload.output_config).toEqual(effort ? { effort } : undefined);
      expect(payload).not.toHaveProperty("temperature");
      expect(resolveMantleReply(model, options)).toEqual({
        maxTokens: 1000,
        thinkingEnabled: effort !== undefined,
        ...(effort ? { effort } : {}),
      });
    },
  );

  it("disables legacy thinking when the adjusted budget is below 1024", () => {
    const options = captureStreamOptions(
      createReasoningModel("claude-haiku-4-5", "Claude Haiku 4.5", { maxTokens: 1500 }),
      { reasoning: "low" },
    );
    expect(options).toMatchObject({ maxTokens: 1500, thinkingEnabled: false });
    expect(options).not.toHaveProperty("thinkingBudgetTokens");
  });

  it.each([
    { name: "remapping", thinkingLevelMap: { medium: "low" } },
    {
      name: "exclusion",
      thinkingLevelMap: { medium: null, high: null, xhigh: null, max: null },
    },
  ] as const)("honors Opus 5.5 effort $name in the Messages body", async ({ thinkingLevelMap }) => {
    const model = createReasoningModel("claude-opus-5-5", "Claude Opus 5.5", {
      thinkingLevelMap,
    });
    expect(await captureMessagesPayload(model, { maxTokens: 1000 })).toMatchObject({
      max_tokens: 1000,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
  });

  it("preserves Mantle's xhigh legacy budget independently of high", () => {
    const thinkingBudgets = { high: 4096, xhigh: 6144 };
    const options = captureStreamOptions(
      createReasoningModel("claude-haiku-4-5", "Claude Haiku 4.5"),
      { reasoning: "xhigh", thinkingBudgets, maxTokens: 2048 },
    );
    expect(options).toMatchObject({
      maxTokens: 2048 + 6144,
      thinkingEnabled: true,
      thinkingBudgetTokens: 6144,
    });
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("defaults %s to adaptive medium", (id) => {
    expect(captureStreamOptions(createReasoningModel(id, id))).toMatchObject({
      thinkingEnabled: true,
      effort: "medium",
    });
  });

  it("defaults Mythos 5 to adaptive high reasoning", () => {
    const options = captureStreamOptions(
      createReasoningModel("claude-mythos-5", "Claude Mythos 5", {
        thinkingLevelMap: { off: "low", minimal: "low", xhigh: "xhigh", max: "max" },
      }),
      { maxTokens: 1_000, temperature: 0.2 },
    );
    expect(options).toMatchObject({ thinkingEnabled: true, effort: "high", maxTokens: 1_000 });
    expect(options).not.toHaveProperty("thinkingBudgetTokens");
    expect(options.temperature).toBeUndefined();
  });

  it("applies transport effort only on omission for the admitted Claude families", async () => {
    vi.resetModules();
    vi.doMock("./model-profiles/claude-effort.generated.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./model-profiles/claude-effort.generated.js")>()),
      MANTLE_CLAUDE_DEFAULT_THINKING_LEVEL: "medium",
    }));
    try {
      const { createMantleAnthropicStreamFn: create } =
        await import("./mantle-anthropic.runtime.js");
      const send = create();
      function capture(id: string, reasoning?: SimpleStreamOptions["reasoning"]) {
        return captureMessagesPayload(
          createReasoningModel(id, id),
          { maxTokens: 1000, temperature: 0.2, reasoning },
          send,
        );
      }
      for (const id of [
        "claude-opus-5",
        "claude-sonnet-5",
        "claude-mythos-5",
        "claude-mythos-preview",
      ]) {
        const request = await capture(id);
        expect(request).toMatchObject({
          model: `anthropic.${id}`,
          max_tokens: 1000,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
        });
        expect(request).not.toHaveProperty("temperature");
        expect((await capture(id, "high")).output_config).toMatchObject({ effort: "high" });
        expect((await capture(id, "minimal")).output_config).toMatchObject({ effort: "low" });
      }
      for (const id of [
        "claude-opus-5-6",
        "claude-sonnet-5-6",
        "claude-sonnet-5",
        "claude-mythos-5",
        "claude-mythos-preview",
      ]) {
        expect((await capture(id, "off")).output_config).toMatchObject({ effort: "low" });
      }
      for (const level of ["max", "xhigh"] as const) {
        expect((await capture("claude-mythos-preview", level)).output_config).toMatchObject({
          effort: "high",
        });
      }
      expect(await capture("claude-opus-5", "off")).not.toHaveProperty("output_config");
      expect(await capture("claude-opus-4-7")).not.toHaveProperty("output_config");
    } finally {
      vi.doUnmock("./model-profiles/claude-effort.generated.js");
      vi.resetModules();
    }
  });
});
