import type { ToolResultMessage } from "@openclaw/llm-core";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { freezeJsonSnapshot } from "../../../shared/immutable-data.js";
import "../../test-helpers/agent-session-token-mock.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { createZeroUsageFixture } from "../../test-helpers/usage-fixtures.js";

let estimateLlmBoundaryTokenPressure: typeof import("./preemptive-compaction.js").estimateLlmBoundaryTokenPressure;
let buildPrePromptContextBudgetStatus: typeof import("./preemptive-compaction.js").buildPrePromptContextBudgetStatus;
let estimateToolSchemaTokenPressure: typeof import("./preemptive-compaction.js").estimateToolSchemaTokenPressure;
let estimateRenderedLlmBoundaryTokenPressure: typeof import("./preemptive-compaction.js").estimateRenderedLlmBoundaryTokenPressure;
let formatPrePromptPrecheckLog: typeof import("./preemptive-compaction.js").formatPrePromptPrecheckLog;
let shouldPreemptivelyCompactBeforePrompt: typeof import("./preemptive-compaction.js").shouldPreemptivelyCompactBeforePrompt;
let resolveProjectedRequestPressure: typeof import("./preemptive-compaction.js").resolveProjectedRequestPressure;
let resolvePersistedRequestAnchor: typeof import("./preemptive-compaction.js").resolvePersistedRequestAnchor;

beforeAll(async () => {
  vi.resetModules();
  ({
    estimateLlmBoundaryTokenPressure,
    buildPrePromptContextBudgetStatus,
    estimateRenderedLlmBoundaryTokenPressure,
    estimateToolSchemaTokenPressure,
    formatPrePromptPrecheckLog,
    shouldPreemptivelyCompactBeforePrompt,
    resolveProjectedRequestPressure,
    resolvePersistedRequestAnchor,
  } = await import("./preemptive-compaction.js"));
});

let timestamp = 1;

function makeAssistantHistory(text: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: timestamp++,
  } as AgentMessage;
}

function shortHistoryInput() {
  return {
    messages: [makeAssistantHistory("short history")],
    systemPrompt: "sys",
    prompt: "hello",
    contextTokenBudget: 10_000,
    reserveTokens: 1_000,
  };
}

function makeProviderAssistant(params: {
  promptTokens: number;
  totalTokens: number;
  text?: string;
}): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: params.text ?? "provider answer" }],
    usage: {
      ...createZeroUsageFixture(),
      input: params.promptTokens,
      output: params.totalTokens - params.promptTokens,
      totalTokens: params.totalTokens,
      contextUsage: {
        state: "available",
        promptTokens: params.promptTokens,
        totalTokens: params.totalTokens,
      },
    },
    stopReason: "stop",
    timestamp: timestamp++,
  } as AgentMessage;
}

function makeUnavailableAssistant(params: {
  totalTokens: number;
  legacyCli?: boolean;
}): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "usage unavailable" }],
    api: params.legacyCli ? "cli" : "anthropic-messages",
    usage: {
      ...createZeroUsageFixture(),
      input: params.totalTokens,
      totalTokens: params.totalTokens,
      ...(params.legacyCli ? {} : { contextUsage: { state: "unavailable" as const } }),
    },
    stopReason: "stop",
    timestamp: timestamp++,
  } as AgentMessage;
}

function makeToolResultMessage(...texts: string[]): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: `call_${timestamp}`,
    toolName: "read",
    content: texts.map((text) => ({ type: "text", text })),
    isError: false,
    timestamp: timestamp++,
  };
}

function makeJsonToolResultMessage(payload: unknown): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: `call_${timestamp}`,
    toolName: "json_tool",
    content: [{ type: "json", payload }],
    isError: false,
    timestamp: timestamp++,
  } as unknown as AgentMessage;
}

function makeAssistantToolCall(args: unknown): AgentMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: `call_${timestamp}`,
        name: "bulk_lookup",
        arguments: args,
      },
    ],
    timestamp: timestamp++,
  } as AgentMessage;
}

describe("preemptive-compaction", () => {
  it("admits a screenshot on Astra without discounting the same history on another route", () => {
    const model = makeProviderModelFixture({
      id: "gpt-6-astra",
      provider: "openai",
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      input: ["text", "image"],
      imageTokenProfile: "openai-astra-patches",
    });
    const screenshot = makeToolResultMessage();
    screenshot.content.push({
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAABLAAAALp",
    });
    freezeJsonSnapshot(screenshot);
    const pressure = (activeModel: typeof model) =>
      resolveProjectedRequestPressure({
        context: { messages: [screenshot] },
        model: activeModel,
        contextTokenBudget: 1500,
        reserveTokens: 0,
      });
    expect(pressure(model).route).toBe("fits");
    expect(pressure({ ...model, imageTokenProfile: undefined }).route).not.toBe("fits");
    expect(pressure(model).route).toBe("fits");
  });

  it("admits a fresh request with a large description-heavy tool catalog", () => {
    const tools = Array.from({ length: 101 }, (_, index) => ({
      name: "knowledge_record_" + index,
      description:
        "Read and update evidence-backed records in the selected knowledge store. Keep source references and use the supplied fields to identify the record. ".repeat(
          9,
        ),
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 8 }, (_property, field) => [
            "record_field_" + field,
            {
              type: "string",
              description:
                "The record value to search for or retain with the source evidence. Omit this field when it does not apply to the requested operation.",
            },
          ]),
        ),
        required: ["record_field_0"],
        additionalProperties: false,
      },
    }));
    const systemPrompt =
      "Use the configured tools to answer the request from the current conversation. ".repeat(380);
    const prompt = "BUDGET-QA-PING";
    const projected = resolveProjectedRequestPressure({
      context: { systemPrompt, tools, messages: [{ role: "user", content: prompt, timestamp: 1 }] },
      contextTokenBudget: 110_000,
      reserveTokens: 0,
    });
    const preflight = shouldPreemptivelyCompactBeforePrompt({
      messages: [],
      systemPrompt,
      prompt,
      toolSchemaTokens: estimateToolSchemaTokenPressure(tools),
      contextTokenBudget: 110_000,
      reserveTokens: 0,
    });
    expect(projected.estimatedPromptTokens).toBeGreaterThanOrEqual(62_513);
    expect(projected.route).toBe("fits");
    expect(preflight.route).toBe("fits");
  });

  it.each([
    ["synthetic tool result ", 11_051, true],
    ["a9f32c078db41e65", 50_215, false],
  ] as const)(
    "admits prose but protects dense pending data: %s",
    (pattern, measuredTokens, fits) => {
      const text = pattern.repeat(Math.ceil(16_031 / pattern.length)).slice(0, 16_031);
      const decision = resolveProjectedRequestPressure({
        context: { messages: [makeToolResultMessage(...Array<string>(5).fill(text))] },
        previousRequest: { requestIndex: 1, messageCount: 0, contextTokens: 107 },
        contextTokenBudget: 32_768,
        reserveTokens: 0,
      });
      expect(decision.estimatedPromptTokens).toBeGreaterThanOrEqual(measuredTokens);
      expect(decision.route === "fits").toBe(fits);
    },
  );

  it("rejects short-key JSON that exceeds the measured provider window", () => {
    const text = '{"id":123,"ok":false,"path":"src/a.ts","value":[1,2,3]}\n'
      .repeat(1300)
      .slice(0, 65_000);
    const decision = resolveProjectedRequestPressure({
      context: { messages: [makeToolResultMessage(text)] },
      previousRequest: { requestIndex: 1, messageCount: 0, contextTokens: 107 },
      contextTokenBudget: 20_000,
      reserveTokens: 0,
    });
    expect(decision.estimatedPromptTokens).toBeGreaterThanOrEqual(26_806);
    expect(decision.route).not.toBe("fits");
  });

  it("routes predicted overflow from already-sent tool results to compaction", () => {
    const sentOutput = "alpha beta gamma delta epsilon ".repeat(500);
    const messages = [
      makeAgentAssistantMessage({ content: [{ type: "text", text: "read previous reports" }] }),
      ...Array.from({ length: 8 }, () => makeToolResultMessage(sentOutput)),
      makeAgentAssistantMessage({ content: [{ type: "text", text: "reports received" }] }),
    ];
    const decision = resolveProjectedRequestPressure({
      context: { messages },
      previousRequest: { requestIndex: 1, messageCount: messages.length, contextTokens: 41_000 },
      contextTokenBudget: 40_000,
      reserveTokens: 0,
    });

    expect(decision).toMatchObject({
      pressureSource: "provider_context_usage",
      promptBudgetBeforeReserve: 40_000,
      route: "compact_only",
      toolResultReducibleChars: 0,
    });
    expect([decision.estimatedPromptTokens, decision.overflowTokens]).toEqual([41_015, 1_015]);
  });

  const verboseHistory =
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu ".repeat(40);

  it("prices a model-switch request locally instead of another model's measured request", () => {
    const model = makeProviderModelFixture({
      id: "gpt-5.5",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      contextWindow: 272_000,
    });
    // The view replays the previous model's last reply, measured over its full 257k request.
    const measured = (provider: string, id: string): AgentMessage =>
      Object.assign(makeProviderAssistant({ promptTokens: 257_000, totalTokens: 257_100 }), {
        provider,
        model: id,
      });
    const decide = (reply: AgentMessage) =>
      shouldPreemptivelyCompactBeforePrompt({
        messages: [
          { role: "user", content: verboseHistory, timestamp: timestamp++ } as AgentMessage,
          reply,
          { role: "user", content: "switch now", timestamp: timestamp++ } as AgentMessage,
        ],
        model,
        systemPrompt: "sys",
        prompt: "",
        contextTokenBudget: 272_000,
        reserveTokens: 20_000,
      });

    const switched = decide(measured("anthropic", "claude-opus-5-5"));
    expect(switched).toMatchObject({ pressureSource: "transcript_estimate", route: "fits" });
    expect(switched.estimatedPromptTokens).toBeLessThan(5_000);
    expect(decide(measured("openai", "gpt-5.5"))).toMatchObject({
      pressureSource: "provider_context_usage",
      route: "compact_only",
    });
    // Returning after another model's turn that reported no context usage: this model's own
    // older measurement saw a different request, so neither scan reuses it.
    const returning: AgentMessage[] = [
      { role: "user", content: verboseHistory, timestamp: timestamp++ } as AgentMessage,
      measured("openai", "gpt-5.5"),
      { role: "user", content: "switch now", timestamp: timestamp++ } as AgentMessage,
      Object.assign(makeUnavailableAssistant({ totalTokens: 4_000 }), {
        provider: "anthropic",
        model: "claude-opus-5-5",
      }),
      { role: "user", content: "back again", timestamp: timestamp++ } as AgentMessage,
    ];
    expect(
      shouldPreemptivelyCompactBeforePrompt({
        messages: returning,
        model,
        systemPrompt: "sys",
        prompt: "",
        contextTokenBudget: 272_000,
        reserveTokens: 20_000,
      }),
    ).toMatchObject({ pressureSource: "transcript_estimate", route: "fits" });
    expect(resolvePersistedRequestAnchor(returning, model)).toBeUndefined();
    // The prompt preflight names only the route, and prices the switch the same way.
    expect(
      shouldPreemptivelyCompactBeforePrompt({
        messages: [
          { role: "user", content: verboseHistory, timestamp: timestamp++ } as AgentMessage,
          measured("anthropic", "claude-opus-5-5"),
          { role: "user", content: "switch now", timestamp: timestamp++ } as AgentMessage,
        ],
        route: { provider: "openai", id: "gpt-5.5" },
        systemPrompt: "sys",
        prompt: "",
        contextTokenBudget: 272_000,
        reserveTokens: 20_000,
      }),
    ).toMatchObject({ pressureSource: "transcript_estimate", route: "fits" });
  });

  it.each(["empty", "reasoning"] as const)(
    "keeps this model's measurement past another model's failed attempt (%s)",
    (output) => {
      const model = makeProviderModelFixture({
        id: "gpt-5.5",
        provider: "openai",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        contextWindow: 272_000,
      });
      const failed = {
        role: "assistant",
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-5-5",
        content:
          output === "reasoning" ? [{ type: "thinking", thinking: "Planning the next step." }] : [],
        usage: createZeroUsageFixture(),
        stopReason: "error",
        errorMessage: "overloaded",
        timestamp: timestamp++,
      } as AgentMessage;
      // Another model was tried and failed before answering; this model answers again.
      const messages: AgentMessage[] = [
        { role: "user", content: verboseHistory, timestamp: timestamp++ } as AgentMessage,
        Object.assign(makeProviderAssistant({ promptTokens: 257_000, totalTokens: 257_100 }), {
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5.5",
        }),
        { role: "user", content: "keep going", timestamp: timestamp++ } as AgentMessage,
        failed,
      ];
      expect(
        shouldPreemptivelyCompactBeforePrompt({
          messages,
          model,
          systemPrompt: "sys",
          prompt: "",
          contextTokenBudget: 272_000,
          reserveTokens: 20_000,
        }),
      ).toMatchObject({ pressureSource: "provider_context_usage", route: "compact_only" });
      expect(resolvePersistedRequestAnchor(messages, model)).toMatchObject({
        contextTokens: 257_100,
      });
    },
  );

  it("counts the current system prompt after a provider usage boundary", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [
        { role: "user", content: "x".repeat(1_000_000), timestamp: timestamp++ } as AgentMessage,
        makeProviderAssistant({ promptTokens: 240_000, totalTokens: 240_304 }),
        { role: "user", content: "small tail", timestamp: timestamp++ } as AgentMessage,
      ],
      systemPrompt: "new system instruction ".repeat(5_000),
      prompt: "continue",
      contextTokenBudget: 272_000,
      reserveTokens: 20_000,
    });

    expect(result.pressureSource).toBe("provider_context_usage");
    expect(result.estimatedPromptTokens).toBeGreaterThan(result.promptBudgetBeforeReserve);
    expect(result.route).toBe("compact_only");
  });

  it("uses the later assistant boundary when distinct responses have equal totals", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [
        makeProviderAssistant({ promptTokens: 179_900, totalTokens: 180_000, text: "first" }),
        makeToolResultMessage("x".repeat(100_000)),
        makeProviderAssistant({ promptTokens: 179_900, totalTokens: 180_000, text: "second" }),
        { role: "user", content: "small tail", timestamp: timestamp++ } as AgentMessage,
      ],
      prompt: "continue",
      contextTokenBudget: 210_000,
      reserveTokens: 20_000,
    });

    expect(result.estimatedPromptTokens).toBeGreaterThan(180_000);
    expect(result.estimatedPromptTokens).toBeLessThan(190_000);
    expect(result.route).toBe("fits");
  });

  it("still compacts when content after the provider boundary exceeds the budget", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [
        makeProviderAssistant({ promptTokens: 179_900, totalTokens: 180_000 }),
        makeToolResultMessage("x".repeat(40_000)),
      ],
      prompt: "continue",
      contextTokenBudget: 210_000,
      reserveTokens: 20_000,
    });

    expect(result.estimatedPromptTokens).toBeGreaterThan(190_000);
    expect(result.route).not.toBe("fits");
  });

  it("does not scan past a zero unavailable context marker", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: createUnavailableUsageHistory({ totalTokens: 0 }),
      prompt: "continue",
      contextTokenBudget: 210_000,
      reserveTokens: 20_000,
    });

    expect(result.pressureSource).toBe("transcript_estimate");
    expect(result.route).toBe("compact_only");
  });

  it("treats legacy CLI usage without context provenance as a barrier", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: createUnavailableUsageHistory({ totalTokens: 1_000, legacyCli: true }),
      prompt: "continue",
      contextTokenBudget: 210_000,
      reserveTokens: 20_000,
    });

    expect(result.pressureSource).toBe("transcript_estimate");
    expect(result.route).toBe("compact_only");
  });

  it("can reuse an older provider boundary past nonzero unavailable billing usage", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: createUnavailableUsageHistory({ totalTokens: 927_907 }),
      prompt: "continue",
      contextTokenBudget: 210_000,
      reserveTokens: 20_000,
    });

    expect(result.pressureSource).toBe("provider_context_usage");
    expect(result.route).toBe("fits");
  });

  it("formats all-route pre-prompt diagnostics for a fits decision", () => {
    const result = shouldPreemptivelyCompactBeforePrompt(shortHistoryInput());
    const line = formatPrePromptPrecheckLog({
      result,
      sessionKey: "discord:channel:thread",
      sessionId: "session-1",
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      messageCount: 1,
      unwindowedMessageCount: 3,
      contextTokenBudget: 10_000,
      reserveTokens: 1_000,
      sessionFile: "sessions/session-1.json",
    });

    expect(line).toContain("[context-overflow-precheck] pre-prompt check");
    expect(line).toContain("sessionKey=discord:channel:thread");
    expect(line).toContain("provider=anthropic/claude-opus-4-6");
    expect(line).toContain("route=fits");
    expect(line).toContain(`estimatedPromptTokens=${result.estimatedPromptTokens}`);
    expect(line).toContain(`promptBudgetBeforeReserve=${result.promptBudgetBeforeReserve}`);
    expect(line).toContain("overflowTokens=0");
    expect(line).toContain(`toolResultReducibleChars=${result.toolResultReducibleChars}`);
    expect(line).toContain("reserveTokens=1000");
    expect(line).toContain(`effectiveReserveTokens=${result.effectiveReserveTokens}`);
    expect(line).toContain("contextTokenBudget=10000");
    expect(line).toContain("messages=1");
    expect(line).toContain("unwindowedMessages=3");
  });

  it("builds a durable estimated context budget status snapshot", () => {
    const result = shouldPreemptivelyCompactBeforePrompt(shortHistoryInput());

    const status = buildPrePromptContextBudgetStatus({
      result,
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      messageCount: 1,
      unwindowedMessageCount: 3,
      contextTokenBudget: 10_000,
      reserveTokens: 1_000,
      sessionId: "session-1",
      now: 123,
    });

    expect(status).toMatchObject({
      schemaVersion: 1,
      source: "pre-prompt-estimate",
      updatedAt: 123,
      provider: "anthropic",
      model: "claude-opus-4-6",
      route: "fits",
      shouldCompact: false,
      contextTokenBudget: 10_000,
      promptBudgetBeforeReserve: result.promptBudgetBeforeReserve,
      reserveTokens: 1_000,
      effectiveReserveTokens: result.effectiveReserveTokens,
      overflowTokens: 0,
      messageCount: 1,
      unwindowedMessageCount: 3,
      sessionId: "session-1",
    });
    expect(status.remainingPromptBudgetTokens).toBe(
      result.promptBudgetBeforeReserve - result.estimatedPromptTokens,
    );
  });

  it("uses the larger unwindowed message estimate when explicitly provided", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [makeAssistantHistory("small assembled window")],
      unwindowedMessages: [makeAssistantHistory(verboseHistory.repeat(4))],
      systemPrompt: "sys",
      prompt: "hello",
      contextTokenBudget: 500,
      reserveTokens: 50,
    });

    expect(result.shouldCompact).toBe(true);
    expect(result.route).toBe("compact_only");
    expect(result.estimatedPromptTokens).toBeGreaterThan(result.promptBudgetBeforeReserve);
  });

  it("uses rendered LLM-boundary pressure when the runtime owns the final payload shape", () => {
    const renderedPrompt = "x".repeat(60_000);
    const estimatedPromptTokens = estimateRenderedLlmBoundaryTokenPressure({
      systemPrompt: "sys",
      prompt: renderedPrompt,
    });
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [makeAssistantHistory("the transcript view is intentionally small")],
      systemPrompt: "sys",
      prompt: "small prompt before runtime projection",
      contextTokenBudget: 16_000,
      reserveTokens: 4_000,
      llmBoundaryTokenPressure: {
        estimatedPromptTokens,
        source: "test_rendered_payload",
        renderedChars: renderedPrompt.length,
      },
    });

    expect(result.pressureSource).toBe("test_rendered_payload");
    expect(result.estimatedPromptTokens).toBe(estimatedPromptTokens);
    expect(result.route).toBe("compact_only");
    expect(result.shouldCompact).toBe(true);
  });

  it("counts array/object tool-result payloads at the LLM boundary", () => {
    const objectPayload = {
      rows: Array.from({ length: 120 }, (_, index) => ({
        path: `/tmp/generated-${index}.txt`,
        body: "x".repeat(1_500),
      })),
    };
    const messages = [makeJsonToolResultMessage(objectPayload)];
    const estimatedPromptTokens = estimateLlmBoundaryTokenPressure({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
    });

    expect(estimatedPromptTokens).toBeGreaterThan(40_000);

    const result = shouldPreemptivelyCompactBeforePrompt({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget: 40_000,
      reserveTokens: 20_000,
    });

    expect(result.route).not.toBe("fits");
    expect(result.estimatedPromptTokens).toBe(estimatedPromptTokens);
    expect(result.overflowTokens).toBeGreaterThan(0);
  });

  it("counts assistant tool-call arguments instead of trusting text-only token estimates", () => {
    const messages = [
      makeAssistantToolCall({
        queryPlan: "find relevant files",
        candidates: Array.from({ length: 100 }, (_, index) => ({
          path: `/repo/file-${index}.ts`,
          content: "z".repeat(1_000),
        })),
      }),
    ];
    const estimatedPromptTokens = estimateLlmBoundaryTokenPressure({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
    });

    expect(estimatedPromptTokens).toBeGreaterThan(30_000);
  });

  it("caps reserve tokens so small context models keep usable prompt budget", () => {
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [makeAssistantHistory("short history")],
      systemPrompt: "sys",
      prompt: "hello",
      contextTokenBudget: 16_000,
      reserveTokens: 20_000,
    });

    expect(result.effectiveReserveTokens).toBe(4_000);
    expect(result.promptBudgetBeforeReserve).toBe(12_000);
    expect(result.shouldCompact).toBe(false);
    expect(result.route).toBe("fits");
  });

  it("estimates CJK tool results at roughly one token per character", () => {
    const cjkText = "中".repeat(85_000);
    const toolResultTokens = estimateLlmBoundaryTokenPressure({
      messages: [makeToolResultMessage(cjkText)],
      systemPrompt: "sys",
      prompt: "continue",
    });
    const assistantTokens = estimateLlmBoundaryTokenPressure({
      messages: [makeAssistantHistory(cjkText)],
      systemPrompt: "sys",
      prompt: "continue",
    });
    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [makeToolResultMessage(cjkText)],
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget: 128_000,
      reserveTokens: 20_000,
    });

    expect(toolResultTokens).toBeGreaterThanOrEqual(assistantTokens);
    expect(toolResultTokens - assistantTokens).toBeLessThanOrEqual(5);
    expect(result.estimatedPromptTokens).toBe(toolResultTokens);
    expect(result.promptBudgetBeforeReserve).toBeGreaterThan(result.estimatedPromptTokens);
    expect(result.route).toBe("fits");
    expect(result.shouldCompact).toBe(false);
    expect(result.overflowTokens).toBe(0);
  });

  it("includes tool schema tokens in the precheck estimate so large catalogs trigger overflow", () => {
    const messages = [makeAssistantHistory("short conversation text")];
    const contextTokenBudget = 128_000;
    const reserveTokens = 20_000;

    const withoutTools = shouldPreemptivelyCompactBeforePrompt({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget,
      reserveTokens,
    });

    const toolSchemaTokens = estimateToolSchemaTokenPressure(
      Array.from({ length: 79 }, (_, i) => ({
        name: `tool_${i}`,
        description: "a9f32c078db41e65".repeat(400),
        parameters: { type: "object", properties: { arg: { type: "string" } } },
      })),
    );

    expect(toolSchemaTokens).toBeGreaterThanOrEqual(317_977);
    expect(toolSchemaTokens).toBeGreaterThan(contextTokenBudget - reserveTokens);

    const withTools = shouldPreemptivelyCompactBeforePrompt({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget,
      reserveTokens,
      toolSchemaTokens,
    });

    expect(withoutTools.route).toBe("fits");
    expect(withTools.route).not.toBe("fits");
    expect(withTools.estimatedPromptTokens).toBeGreaterThan(withoutTools.estimatedPromptTokens);
    expect(withTools.overflowTokens).toBeGreaterThan(0);
  });

  it("does not double-count tool schema tokens when a provider boundary is available", () => {
    const providerTotal = 100_000;
    const messages = [
      makeProviderAssistant({ promptTokens: 80_000, totalTokens: providerTotal }),
      makeAssistantHistory("additional conversation after boundary"),
    ];
    const toolSchemaTokens = 40_000;
    const contextTokenBudget = 150_000;
    const reserveTokens = 20_000;

    const withoutToolSchema = shouldPreemptivelyCompactBeforePrompt({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget,
      reserveTokens,
    });

    const withToolSchema = shouldPreemptivelyCompactBeforePrompt({
      messages,
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget,
      reserveTokens,
      toolSchemaTokens,
    });

    expect(withToolSchema.estimatedPromptTokens).toBe(withoutToolSchema.estimatedPromptTokens);
    expect(withToolSchema.pressureSource).toBe("provider_context_usage");
  });

  it("does not throw when tool-result content cannot be serialized", () => {
    const circular: Record<string, unknown> = { self: undefined };
    circular.self = circular;
    const message = {
      role: "toolResult",
      toolCallId: "call_circular",
      toolName: "bad_tool",
      content: circular,
      isError: false,
      timestamp: timestamp++,
    } as unknown as AgentMessage;

    const result = shouldPreemptivelyCompactBeforePrompt({
      messages: [message],
      systemPrompt: "sys",
      prompt: "continue",
      contextTokenBudget: 128_000,
      reserveTokens: 20_000,
    });

    expect(Number.isFinite(result.estimatedPromptTokens)).toBe(true);
  });
});

function createUnavailableUsageHistory(params: Parameters<typeof makeUnavailableAssistant>[0]) {
  return [
    { role: "user", content: "x".repeat(1_000_000), timestamp: timestamp++ } as AgentMessage,
    makeProviderAssistant({ promptTokens: 179_900, totalTokens: 180_000 }),
    makeUnavailableAssistant(params),
  ];
}
