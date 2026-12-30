import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAIResponsesTransportStreamFn } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import {
  AssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type ToolCall,
} from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { onTestFinished, expect, it, vi } from "vitest";
import {
  captureToolLoop,
  makeTool,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import {
  completedResponse,
  outputItem,
  wireCall,
  wireMessage,
} from "../../packages/ai/src/transports/openai-stream-cases.test-support.js";
import { createDeferred } from "../../test/helpers/promise.js";
import * as agentEvents from "../infra/agent-events.js";
import type { AssistantHistoryMessage, HistoryUsage } from "../llm/types.js";
import { runAgentLoop, type AgentEvent } from "../plugin-sdk/agent-core.js";
import { createEmbeddedRunContextRecoveryState } from "./embedded-agent-runner/run/context-recovery-state.js";
import { createEmbeddedRunFailoverRetryController } from "./embedded-agent-runner/run/failover-retry-controller.js";
import { createSubscribedSessionHarness as subscribe } from "./embedded-agent-subscribe.e2e-harness.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { recordSessionModelUsage } from "./sessions/session-model-usage.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { makeZeroUsageSnapshot } from "./usage.js";

function createSubscribedSessionHarness(params: Parameters<typeof subscribe>[0]) {
  const harness = subscribe(params);
  onTestFinished(() => harness.subscription.unsubscribe());
  return harness;
}

const retryingCompactionEnd = () =>
  ({
    type: "compaction_end",
    reason: "overflow",
    outcome: { status: "completed", tokensBefore: 100, tokensAfter: 50, willRetry: true },
  }) as const;

type StreamUsage = AssistantMessage["usage"] & { reasoningTokens?: number };
type UsageCall = Pick<AssistantMessage, "responseId" | "turnId"> & {
  usage: StreamUsage;
  streamedUsage?: StreamUsage;
  text?: string;
  asyncTool?: boolean;
  stopReason?: "stop" | "error" | "aborted";
};

function makeUsage(
  values: Partial<Omit<StreamUsage, "cost">> & { cost?: number; billed?: boolean } = {},
): StreamUsage {
  const { cost = 0, billed, ...tokens } = values;
  const usage = { ...makeZeroUsageSnapshot(), ...tokens };
  usage.totalTokens =
    tokens.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  usage.cost = {
    ...usage.cost,
    total: cost,
    ...(billed ? { totalOrigin: "provider-billed" } : {}),
  };
  return usage;
}

function expectedUsage(input: number, output: number, cost = 0, billed = false) {
  return {
    input,
    output,
    total: input + output,
    cost: { total: cost, ...(billed ? { totalOrigin: "provider-billed" } : {}) },
  };
}

const usageEvents = (mock: ReturnType<typeof vi.fn>) =>
  mock.mock.calls.map(([event]) => event).filter((event) => event.stream === "usage");

async function runUsageCalls(
  { emit, subscription }: ReturnType<typeof createSubscribedSessionHarness>,
  calls: UsageCall[],
  onEvent?: (event: AgentEvent) => void,
): Promise<AssistantHistoryMessage[]> {
  const model = makeProviderModelFixture({
    id: "usage-model",
    name: "Usage Model",
    api: "openai-completions",
    provider: "test-provider",
    baseUrl: "https://example.test",
    contextWindow: 100_000,
    maxTokens: 8_000,
  });
  const completed: AssistantHistoryMessage[] = [];
  let callIndex = 0;
  await runAgentLoop(
    [{ role: "user", content: "First request.", timestamp: 0 }],
    {
      systemPrompt: "",
      messages: [],
      tools: [
        {
          name: "lookup",
          label: "Lookup",
          description: "Fixture lookup",
          parameters: Type.Object({}),
          execute: async () => ({ content: [], details: {}, terminate: true }),
        },
      ],
    },
    {
      model,
      convertToLlm: (messages) =>
        messages.filter((message): message is Message =>
          ["user", "assistant", "toolResult"].includes(message.role),
        ),
      getFollowUpMessages: async () =>
        callIndex < calls.length
          ? [{ role: "user", content: "Next request.", timestamp: callIndex }]
          : [],
    },
    async (event) => {
      emit(event);
      if (event.type === "message_end" && event.message.role === "assistant") {
        completed.push(structuredClone(event.message));
      }
      onEvent?.(event);
      if (event.type === "agent_end") {
        await subscription.waitForPendingEvents();
      }
    },
    undefined,
    () => {
      const call = expectDefined(calls[callIndex++], "Expected a configured model call");
      const text = call.text ?? "Reply.";
      const asyncCall: ToolCall = {
        type: "toolCall",
        id: "lookup-1",
        name: "lookup",
        arguments: {},
        async: true,
      };
      const message: AssistantMessage = {
        role: "assistant",
        content: [...(call.asyncTool ? [asyncCall] : []), { type: "text", text }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: call.responseId,
        turnId: call.turnId,
        usage: call.usage,
        stopReason: call.stopReason ?? "stop",
        ...(call.stopReason && call.stopReason !== "stop"
          ? { errorMessage: "Provider stopped." }
          : {}),
        timestamp: callIndex,
      };
      const stream = new AssistantMessageEventStream();
      stream.push({ type: "start", partial: { ...message, content: [], usage: makeUsage() } });
      if (call.asyncTool) {
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: asyncCall,
          partial: { ...message, content: [asyncCall] },
        });
      }
      if (call.streamedUsage) {
        stream.push({
          type: "text_end",
          contentIndex: 0,
          content: text,
          partial: { ...message, usage: call.streamedUsage },
        });
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        stream.push({ type: "error", reason: message.stopReason, error: message });
      } else {
        stream.push({ type: "done", reason: "stop", message });
      }
      stream.end();
      return stream;
    },
  );
  expect(callIndex).toBe(calls.length);
  return completed;
}

it("does not count a provider refusal as recovered model progress", () => {
  const recovery = createEmbeddedRunContextRecoveryState();
  recovery.overflowRecoveryAttempted = true;
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "run-progress",
    onContextAccountingEvent: (event) => recovery.observeContextAccounting(event),
  });
  const message = makeAssistantMessageFixture({
    content: [{ type: "text", text: "Response" }],
    errorMessage: undefined,
    stopReason: "stop",
    diagnostics: [{ type: "provider_refusal", timestamp: 1 }],
  });
  emit({ type: "message_start", message });
  emit({
    type: "message_update",
    message,
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Response" },
  });
  expect(subscription.hasSuccessfulModelResponse()).toBe(false);

  emit({ type: "message_end", message });
  expect(subscription.hasSuccessfulModelResponse()).toBe(false);
  expect(recovery.overflowRecoveryAttempted).toBe(true);
  emit({ type: "turn_end", message, toolResults: [] });
  expect(subscription.hasSuccessfulModelResponse()).toBe(false);
  expect(recovery.overflowRecoveryAttempted).toBe(true);
});

it.each(["error", "stop"] as const)(
  "uses response completion after an async fragment ending with %s",
  async (stopReason) => {
    let nowMs = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const recovery = createEmbeddedRunContextRecoveryState();
    recovery.overflowRecoveryAttempted = true;
    const harness = createSubscribedSessionHarness({
      runId: "async-progress",
      onContextAccountingEvent: (event) => recovery.observeContextAccounting(event),
    });
    const controller = createEmbeddedRunFailoverRetryController({
      runInput: {
        runParams: {
          sessionId: "async-progress",
          sessionFile: "unused",
          runId: "async-progress",
          workspaceDir: "/tmp/async-progress",
          prompt: "Continue",
          timeoutMs: 300_000,
        },
        globalLane: "test",
        agentDir: "/tmp/async-progress",
        fallbackConfigured: false,
        startedAtMs: nowMs,
      },
      preparedRuntime: {
        provider: "test-provider",
        modelId: "usage-model",
        profileFailureStore: { version: 1, profiles: {} },
        snapshot: () => ({
          lastProfileId: undefined,
          pluginHarnessOwnsTransport: false,
          agentHarness: { id: "embedded" },
        }),
        getApiKeyInfo: () => null,
        advanceAttemptAuthProfile: async () => false,
      },
      getSessionId: () => "async-progress",
    });
    const messages: string[] = [];
    try {
      controller.observeAttempt({ providerRetryMaxRetries: 1 });
      await expect(controller.maybeRetryTransient({ reason: "timeout" })).resolves.toBe(true);
      nowMs += 130_000;
      await runUsageCalls(
        harness,
        [{ asyncTool: true, stopReason, usage: makeUsage() }],
        (event) => {
          if (event.type === "message_end" && event.message.role === "assistant") {
            messages.push(event.message.stopReason);
            expect(harness.subscription.hasSuccessfulModelResponse()).toBe(false);
            expect(recovery.overflowRecoveryAttempted).toBe(true);
          }
        },
      );
      expect(messages).toEqual(["toolUse", stopReason]);
      expect(recovery.overflowRecoveryAttempted).toBe(stopReason !== "stop");
      controller.observeAttempt({
        providerRetryMaxRetries: 1,
        hasSuccessfulModelResponse: harness.subscription.hasSuccessfulModelResponse(),
      });
      await expect(controller.maybeRetryTransient({ reason: "timeout" })).resolves.toBe(
        stopReason === "stop",
      );
      expect(controller.transientRetryCount).toBe(1);
    } finally {
      now.mockRestore();
      harness.subscription.unsubscribe();
    }
  },
);

it.each(["streamed", "recovered"])(
  "counts %s text before an async tool only on the response tail",
  async (arrival) => {
    const model = makeProviderModelFixture<"openai-responses">({
      id: "gpt-6-astra",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      cost: { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 50 },
    });
    const text = { ...wireMessage("msg_progress", "Checking."), phase: "commentary" };
    const call = { ...wireCall("lookup", "lookup"), status: "completed", async: true };
    const events = [
      ...(arrival === "streamed"
        ? [
            outputItem("added", { ...text, status: "in_progress", content: [] }),
            outputItem("done", text),
            outputItem("added", { ...call, status: "in_progress", arguments: "" }, 1),
            outputItem("done", call, 1),
          ]
        : []),
      completedResponse("resp_lookup", [text, call], {
        model: model.id,
        object: "response",
        end_turn: false,
        usage: {
          input_tokens: 1200,
          input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
          output_tokens: 50,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 1250,
        },
      }),
    ];
    const host = createAiTransportHost({
      buildModelFetch: () => async () =>
        new Response(
          events
            .map(
              (event, sequence_number) =>
                `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
            )
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const onAgentEvent = vi.fn();
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: `usage-${arrival}`,
      lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration(),
      onAgentEvent,
    });
    const executed: string[] = [];
    const messages = await runWithAiTransportHost(
      host,
      () =>
        captureToolLoop({
          tools: [makeTool("lookup", executed), { ...makeTool("sessions_yield"), async: false }],
          config: { model, apiKey: "test-key", transport: "sse", shouldStopAfterTurn: () => true },
          streamFn: createOpenAIResponsesTransportStreamFn(),
          onEvent: emit,
        }).run,
    );
    await subscription.waitForPendingEvents();
    expect(executed).toEqual(["lookup"]);
    expect(messages.filter((message) => message.role === "assistant")).toMatchObject([
      { stopReason: "toolUse", usage: { totalTokens: 0, cost: { total: 0 } } },
      { stopReason: "stop", usage: { totalTokens: 1250, cost: { total: 0.005284 } } },
    ]);
    expect(subscription.getUsageTotals()).toMatchObject({
      input: 176,
      cacheRead: 1024,
      output: 50,
      total: 1250,
      cost: { total: 0.005284 },
    });
    expect(usageEvents(onAgentEvent)).toEqual([
      { stream: "usage", data: { outputTokens: 50, totalTokens: 1_250 } },
    ]);
  },
);

it("accounts queued message_end delivery across a retry", async () => {
  const deliveryGate = createEnteredGate();
  const secondCompleted = createDeferred();
  const admittedUsage: HistoryUsage[] = [];
  const onAgentEvent = vi.fn();
  const onModelUsage = vi.fn();
  const onBlockReplyFlush = vi.fn();
  const onBlockReply = vi.fn().mockImplementationOnce(() => {
    return deliveryGate.hold();
  });
  const harness = createSubscribedSessionHarness({
    runId: "queued-usage-message_end",
    lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration(),
    sessionPersistence: "detached",
    blockReplyBreak: "message_end",
    onBlockReply,
    onBlockReplyFlush,
    onAgentEvent,
    onModelUsage,
  });
  const { emit, subscription } = harness;
  const running = runUsageCalls(
    harness,
    [
      {
        text: "First reply.",
        responseId: "first-provider-response",
        streamedUsage: makeUsage({ input: 100, output: 12, cost: 0.125, billed: true }),
        usage: makeUsage(),
      },
      {
        text: "Second reply.",
        turnId: "second-runtime-turn",
        streamedUsage: makeUsage({ input: 200, output: 8, cost: 0.5, billed: true }),
        usage: makeUsage(),
      },
    ],
    (event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant") {
        return;
      }
      admittedUsage.push(structuredClone(event.message.usage));
      if (admittedUsage.length === 1) {
        emit(retryingCompactionEnd());
      }
      if (admittedUsage.length === 2) {
        secondCompleted.resolve();
      }
    },
  );
  try {
    await Promise.race([deliveryGate.entered, running]);
    await Promise.race([secondCompleted.promise, running]);
    expect(onBlockReply).toHaveBeenCalledOnce();
    expect(onBlockReplyFlush).not.toHaveBeenCalled();
    expect(admittedUsage).toMatchObject([
      { input: 100, output: 12, totalTokens: 112, cost: { total: 0.125 } },
      { input: 200, output: 8, totalTokens: 208, cost: { total: 0.5 } },
    ]);
    expect(onModelUsage.mock.calls).toMatchObject([
      [
        { input: 100, output: 12, cacheRead: 0, cacheWrite: 0 },
        { responseId: "first-provider-response" },
      ],
      [{ input: 200, output: 8, cacheRead: 0, cacheWrite: 0 }, { turnId: "second-runtime-turn" }],
    ]);
    expect(subscription.getUsageTotals()).toMatchObject(expectedUsage(300, 20, 0.625));
    expect(subscription.getLastAssistantUsage()).toMatchObject(expectedUsage(200, 8, 0.5, true));
    expect(usageEvents(onAgentEvent)).toEqual([
      { stream: "usage", data: { outputTokens: 12, totalTokens: 112 } },
      { stream: "usage", data: { outputTokens: 20, totalTokens: 320 } },
    ]);
  } finally {
    deliveryGate.release();
    await running.finally(() => subscription.unsubscribe());
  }
  expect(onBlockReply).toHaveBeenCalledTimes(2);
  expect(onBlockReplyFlush.mock.calls.map(([event]) => event.reason)).toEqual([
    "message_end",
    "message_end",
    "terminal",
  ]);
});

it.each([
  [
    "billed zero over a later estimate",
    {
      streamedUsage: makeUsage({ input: 7, output: 5, cost: 0, billed: true }),
      usage: makeUsage({ input: 11, output: 3, cost: 0.5 }),
    },
    expectedUsage(11, 3, 0, true),
    14,
  ],
  [
    "authoritative zero token report",
    {
      streamedUsage: makeUsage({ input: 7, output: 5, cost: 0.1 }),
      usage: makeUsage({
        usageReport: { state: "available" },
        contextUsage: { state: "available", promptTokens: 0, totalTokens: 0 },
      }),
    },
    { ...expectedUsage(0, 0), usageReport: { state: "available" } },
    0,
  ],
  [
    "final billing-only zero with streamed tokens",
    {
      streamedUsage: makeUsage({ input: 7, output: 5, cost: 0.1 }),
      usage: makeUsage({ cost: 0, billed: true }),
    },
    expectedUsage(7, 5, 0, true),
    12,
  ],
  [
    "an unmeasured streamed cache before an empty final result",
    {
      streamedUsage: makeUsage({ input: 7, output: 5, cacheTelemetry: { state: "unavailable" } }),
      usage: makeUsage(),
    },
    { ...expectedUsage(7, 5), cacheTelemetry: { state: "unavailable" } },
    12,
  ],
  [
    "mixed streamed cache coverage before an empty final result",
    {
      streamedUsage: makeUsage({
        input: 50,
        output: 4,
        cacheRead: 90,
        cacheWrite: 60,
        cacheTelemetry: { state: "unavailable" },
        cacheUnmeasuredInput: 100,
      }),
      usage: makeUsage(),
    },
    {
      ...expectedUsage(50, 4),
      total: 204,
      cacheRead: 90,
      cacheWrite: 60,
      cacheTelemetry: { state: "unavailable" },
      cacheUnmeasuredInput: 100,
    },
    204,
  ],
  [
    "streamed usage before a zero error result",
    {
      streamedUsage: makeUsage({
        input: 7,
        output: 5,
        cacheWrite: 4,
        cacheTelemetry: { state: "available" },
        cacheWrite1h: 3,
        cacheWrite5m: 1,
        reasoningTokens: 2,
        cost: 0.125,
        billed: true,
      }),
      usage: makeUsage(),
      stopReason: "error",
    },
    {
      ...expectedUsage(7, 5, 0.125, true),
      cacheWrite: 4,
      cacheTelemetry: { state: "available" },
      cacheWrite1h: 3,
      cacheWrite5m: 1,
      reasoningTokens: 2,
      total: 16,
    },
    16,
  ],
  [
    "explicitly unknown context",
    { usage: makeUsage({ contextUsage: { state: "unavailable" } }) },
    { ...expectedUsage(0, 0), contextUsage: { state: "unavailable" } },
    undefined,
  ],
] as const)(
  "settles %s through the core event producer",
  async (name, call, expected, contextTokens) => {
    const onAgentEvent = vi.fn();
    const onContextAccountingEvent = vi.fn();
    const harness = createSubscribedSessionHarness({
      runId: "usage-" + name,
      lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration(),
      onAgentEvent,
      onContextAccountingEvent,
    });
    const { subscription } = harness;
    let terminal: AssistantHistoryMessage | undefined;
    const [completed] = await runUsageCalls(harness, [call], (event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        terminal = event.message;
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
        expect(subscription.getUsageTotals()).toBeUndefined();
        expect(onAgentEvent.mock.calls.some(([emitted]) => emitted.stream === "usage")).toBe(false);
      }
    });
    const { total, cost, ...tokens } = expected;
    expect(completed?.usage).toMatchObject({ ...tokens, totalTokens: total, cost });
    if (contextTokens !== undefined) {
      expect(subscription.getUsageTotals()).toMatchObject({
        ...tokens,
        total,
        cost: { total: cost.total },
      });
    }
    expect(subscription.getLastAssistantUsage()).toMatchObject(expected);
    expect(subscription.getCurrentAttemptAssistant()).toEqual(completed);
    expect(subscription.hasSuccessfulModelResponse()).toBe(completed?.stopReason === "stop");
    expect(onContextAccountingEvent.mock.calls).toEqual([
      [{ kind: "model", contextTokens, successful: false }],
      ...(completed?.stopReason === "stop"
        ? [[{ kind: "model", contextTokens, successful: true }]]
        : []),
    ]);
    expect(usageEvents(onAgentEvent)).toEqual(
      expected.output || call.usage.usageReport?.state === "available"
        ? [
            {
              stream: "usage",
              data: {
                outputTokens: expected.output,
                totalTokens: Math.max(
                  expected.total,
                  expected.input +
                    expected.output +
                    ("cacheRead" in expected ? expected.cacheRead : 0) +
                    ("cacheWrite" in expected ? expected.cacheWrite : 0),
                ),
              },
            },
          ]
        : [],
    );
    expectDefined(terminal, "Expected assistant completion").usage.input = 999;
    const snapshot = expectDefined(
      subscription.getCurrentAttemptAssistant(),
      "Expected owned snapshot",
    );
    expect(snapshot.usage.input).toBe(expected.input);
  },
);

it("keeps both detached snapshots isolated from transcript and terminal mutations", async () => {
  const { emit, subscription } = createSubscribedSessionHarness({ runId: "snapshot-body-memory" });
  const args = { nested: { value: "original" } };
  const tool = makeAssistantMessageFixture({
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: "lookup", name: "lookup", arguments: args }],
  });
  emit({ type: "message_start", message: tool });
  emit({ type: "message_end", message: tool });
  const toolSnapshot = expectDefined(subscription.getCurrentAttemptAssistant(), "Tool snapshot");
  args.nested.value = "projected";
  expect(toolSnapshot.content).toMatchObject([{ arguments: { nested: { value: "original" } } }]);
  const thinking = "Private fixture reasoning.";
  const final = makeAssistantMessageFixture({
    stopReason: "stop",
    content: [
      { type: "thinking", thinking, thinkingSignature: "opaque-replay-signature" },
      { type: "text", text: "[[reply_to:fixture]][[audio_as_voice]]Done." },
    ],
    openclawDelivery: { mediaUrls: ["https://example.test/fixture.png"] },
    usage: makeUsage({ input: 100, output: 50 }),
  });
  emit({ type: "message_start", message: final });
  emit({ type: "message_end", message: final });
  await subscription.waitForPendingEvents();
  const terminal = expectDefined(subscription.getCurrentAttemptAssistant(), "Terminal snapshot");
  expect(terminal.content).toEqual(final.content);
  expect(terminal.openclawDelivery).toMatchObject({ replyToId: "fixture", audioAsVoice: true });
  const sourceReceipt = expectDefined(
    agentEvents.readAgentAssistantSource(final),
    "Source receipt",
  );
  expect(agentEvents.readAgentAssistantSource(terminal)).toBe(sourceReceipt);
  final.content[0] = { type: "thinking", thinking: "projected" };
  final.usage.input = 999;
  expectDefined(final.openclawDelivery?.mediaUrls, "Source media URLs")[0] =
    "https://example.test/projected.png";
  terminal.content[0] = { type: "thinking", thinking: "caller changed terminal" };
  emit({
    type: "message_end",
    message: makeAssistantMessageFixture({
      stopReason: "stop",
      content: [{ type: "text", text: "NO_REPLY" }],
    }),
  });
  await subscription.waitForPendingEvents();
  const kept = expectDefined(subscription.getKeptAnswer(), "Kept answer").assistant;
  expect(kept.content).toEqual([
    { type: "thinking", thinking, thinkingSignature: "opaque-replay-signature" },
    { type: "text", text: "Done." },
  ]);
  expect(kept.usage.input).toBe(100);
  expect(kept.openclawDelivery).toMatchObject({
    mediaUrls: ["https://example.test/fixture.png"],
    replyToId: "fixture",
    audioAsVoice: true,
  });
  expect(agentEvents.readAgentAssistantSource(kept)).toBe(sourceReceipt);
});

it.each([
  { status: "partial", cost: 0.1 },
  { status: "unavailable", cost: 0 },
] as const)("keeps a streamed $status cost when the final usage is empty", async (streamed) => {
  const harness = createSubscribedSessionHarness({ runId: `run-streamed-${streamed.status}` });
  const streamedUsage = makeUsage({ input: 7, output: 5, cost: streamed.cost });
  streamedUsage.cost.status = streamed.status;
  const completed = await runUsageCalls(harness, [{ usage: makeUsage(), streamedUsage }]);
  expect(completed[0]?.usage).toMatchObject({
    input: 7,
    output: 5,
    cost: { total: streamed.cost, status: streamed.status },
  });
  expect(harness.subscription.getUsageTotals()?.costStatus).toBe(streamed.status);
  harness.subscription.unsubscribe();
});

it("keeps a streamed billed total when the final estimate has missing prices", async () => {
  const harness = createSubscribedSessionHarness({
    runId: "run-billed-stream",
    lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration(),
  });
  const usage = makeUsage({ input: 100, output: 20 });
  usage.cost.status = "unavailable";
  const completed = await runUsageCalls(harness, [
    { usage, streamedUsage: makeUsage({ input: 100, output: 20, cost: 0.125, billed: true }) },
  ]);
  const totals = harness.subscription.getUsageTotals();
  expect(totals?.cost).toEqual({ total: 0.125, totalOrigin: "provider-billed" });
  expect(totals).not.toHaveProperty("costStatus");
  expect(completed[0]?.usage.cost).toMatchObject({ total: 0.125, totalOrigin: "provider-billed" });
  expect(completed[0]?.usage.cost).not.toHaveProperty("status");
  harness.subscription.unsubscribe();
});

it("retains billed cost-only usage after a prior model call", async () => {
  const costTotal = 0.125;
  const priorCost = 0.25;
  const onAgentEvent = vi.fn();
  const harness = createSubscribedSessionHarness({
    runId: "run-cost-only",
    lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration(),
    onAgentEvent,
    sessionExtras: { sessionManager: SessionManager.inMemory() },
  });
  const { session, subscription } = harness;
  const usage = makeUsage({ cost: costTotal, billed: true });
  const completed = await runUsageCalls(harness, [
    { usage: makeUsage({ input: 100, output: 20, cost: priorCost }) },
    { usage },
  ]);
  expect(subscription.getUsageTotals()?.cost).toEqual({ total: priorCost + costTotal });
  const lastCallUsage = subscription.getLastAssistantUsage();
  expect(lastCallUsage).toMatchObject({ input: 100, output: 20, total: 120 });
  expect(completed.at(-1)?.usage.cost).toMatchObject({
    total: costTotal,
    totalOrigin: "provider-billed",
  });
  recordSessionModelUsage(session.sessionManager, usage);
  recordSessionModelUsage(session.sessionManager, makeUsage({ input: 5, output: 2, cost: 0.05 }));
  expect(subscription.getUsageTotals()).toMatchObject({
    input: 105,
    output: 22,
    cost: { total: priorCost + costTotal * 2 + 0.05 },
  });
  expect(subscription.getLastAssistantUsage()).toEqual(lastCallUsage);
  expect(usageEvents(onAgentEvent)).toEqual([
    { stream: "usage", data: { outputTokens: 20, totalTokens: 120 } },
    { stream: "usage", data: { outputTokens: 22, totalTokens: 127 } },
  ]);

  subscription.unsubscribe();
  recordSessionModelUsage(session.sessionManager, makeUsage({ input: 9, output: 9, cost: 9 }));
  expect(subscription.getUsageTotals()?.cost).toEqual({
    total: priorCost + costTotal * 2 + 0.05,
  });
});

it.each([
  {
    name: "keeps a successful retry call when later post-call processing fails",
    retryUsage: makeUsage({ input: 240, output: 30 }),
    expected: { input: 240, output: 30, total: 270 },
  },
  {
    name: "restores the previous call when a retry fails before recording usage",
    retryUsage: undefined,
    expected: { input: 100, output: 20, total: 120 },
  },
])("$name", async ({ retryUsage, expected }) => {
  const harness = createSubscribedSessionHarness({ runId: "run-retry-usage" });
  const { emit, subscription } = harness;
  let completed = 0;
  await runUsageCalls(
    harness,
    [
      { text: "Before retry.", usage: makeUsage({ input: 100, output: 20 }) },
      ...(retryUsage ? [{ usage: retryUsage }] : []),
      { usage: makeUsage(), stopReason: "error" },
    ],
    (event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant" || completed++ !== 0) {
        return;
      }
      expect(subscription.assistantTexts).toEqual(["Before retry."]);
      expect(subscription.getLastAssistantTextMessageIndex()).toEqual(expect.any(Number));
      emit(retryingCompactionEnd());
      expect(subscription.hasSuccessfulModelResponse()).toBe(false);
      expect(subscription.assistantTexts).toEqual([]);
      expect(subscription.getLastAssistantTextMessageIndex()).toBeUndefined();
      expect(subscription.getCurrentAttemptAssistant()).toBeUndefined();
    },
  );
  expect(subscription.getLastAssistantUsage()).toMatchObject(expected);
  expect(subscription.hasSuccessfulModelResponse()).toBe(true);
  expect(subscription.getUsageTotals()).toMatchObject(
    retryUsage ? { input: 340, output: 50, total: 390 } : { input: 100, output: 20, total: 120 },
  );
});
