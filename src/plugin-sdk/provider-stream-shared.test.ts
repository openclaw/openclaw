import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { AssistantMessage, Model } from "openclaw/plugin-sdk/llm";
import { createZeroUsageFixture } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it, vi } from "vitest";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import {
  createDeepSeekV4OpenAICompatibleThinkingWrapper as deepSeekWrapper,
  createAnthropicThinkingPrefillPayloadWrapper as prefillWrapper,
  createOpenAICompatibleCompletionsThinkingOffWrapper as thinkingOffWrapper,
  createPayloadPatchStreamWrapper as patchWrapper,
  createPlainTextToolCallCompatWrapper as toolCallWrapper,
  defaultToolStreamExtraParams as toolStreamParams,
  isOpenAICompatibleThinkingEnabled as thinkingEnabled,
  normalizeOpenAICompatibleReasoningPayload as normalizeReasoning,
  normalizeOpenAICompatibleReasoningReplay as normalizeReplay,
  resolveOpenAICompatibleEffortTiers,
  setQwenChatTemplateThinking as setQwenThinking,
  stripTrailingAnthropicAssistantPrefillWhenThinking as stripPrefill,
  transformProviderStreamMessages as transformMessages,
} from "./provider-stream-shared.js";

type StreamEvent = { type: string } & Record<string, unknown>;

it("keeps proxy overrides distinct from generated effort tiers", () => {
  const tiers = ["high", "max"] as const;
  for (const supported of [undefined, [], ["high"], ["high", "none", "low"]]) {
    for (const value of ["none", "low", "max"]) {
      const result = resolveOpenAICompatibleEffortTiers(
        { compat: { supportedReasoningEfforts: supported } },
        "high",
        tiers,
        "high",
        { extraBody: { reasoning_effort: value } },
      );
      expect(result.allowed).toEqual(tiers.filter((tier) => supported?.includes(tier) !== false));
      const excluded = supported?.includes(value) === false;
      expect(result.declared).toBe(supported !== undefined);
      expect(result.override).toBe(excluded ? undefined : value);
      expect(result.disabled).toBe(excluded && value === "none");
    }
  }
});

it("keeps a configured null effort distinct from an omitted or edited scalar", () => {
  for (const configured of [null, undefined, "high"]) {
    const plan = resolveOpenAICompatibleEffortTiers(
      { compat: { supportedReasoningEfforts: ["high"] } },
      "off",
      ["high"],
      "off",
      { extra_body: { reasoning_effort: configured } },
    );
    expect(plan.clearsEffort(null)).toBe(configured === null);
    expect(plan.acceptsEdit(null)).toBe(configured === null);
    expect(plan.clearsEffort(undefined)).toBe(false);
    expect(plan.clearsEffort("high")).toBe(false);
  }
});

it("recognizes the configured thinking object but not an equal replacement", () => {
  const thinking = { type: "disabled" };
  const plan = resolveOpenAICompatibleEffortTiers({}, "off", ["high"], "off", {
    extra_body: { thinking },
  });
  expect(plan.keepsThinking({ thinking }, undefined)).toBe(true);
  expect(plan.keepsThinking({ thinking: { ...thinking } }, undefined)).toBe(false);
  expect(plan.keepsThinking({}, undefined)).toBe(false);
  const unconfigured = resolveOpenAICompatibleEffortTiers({}, "off", ["high"]);
  expect(unconfigured.keepsThinking({}, undefined)).toBe(false);
});

it("intersects declared aliases with every subset of account efforts", () => {
  const tiers = ["low", "high", "xhigh"] as const;
  for (let mask = 0; mask < 1 << tiers.length; mask++) {
    const supportedReasoningEfforts = tiers.filter((_, i) => mask & (1 << i));
    const row = {
      thinkingLevelMap: { max: "high", xhigh: null },
      compat: { reasoningEffortMap: { MAX: " xhigh " }, supportedReasoningEfforts },
    };
    const aliased = resolveOpenAICompatibleEffortTiers(row, "max", tiers);
    expect(aliased.acceptsEdit("xhigh")).toBe(supportedReasoningEfforts.includes("xhigh"));
    expect(aliased).toEqual({
      acceptsEdit: expect.any(Function),
      clearsEffort: expect.any(Function),
      keepsThinking: expect.any(Function),
      switchDisabled: expect.any(Function),
      applySwitch: expect.any(Function),
      declared: true,
      mapped: "xhigh",
      disabled: false,
      allowed: supportedReasoningEfforts,
    });
    const excluded = { ...row, thinkingLevelMap: { max: null, xhigh: null } };
    const hidden = resolveOpenAICompatibleEffortTiers(excluded, "max", tiers);
    expect(hidden.acceptsEdit("xhigh")).toBe(false);
    expect(hidden).toEqual({
      acceptsEdit: expect.any(Function),
      clearsEffort: expect.any(Function),
      keepsThinking: expect.any(Function),
      switchDisabled: expect.any(Function),
      applySwitch: expect.any(Function),
      declared: true,
      mapped: undefined,
      disabled: false,
      allowed: supportedReasoningEfforts.filter((tier) => tier !== "xhigh"),
    });
    expect(
      resolveOpenAICompatibleEffortTiers(
        { ...row, compat: { ...row.compat, supportsReasoningEffort: false } },
        "max",
        tiers,
      ).allowed,
    ).toEqual([]);
  }
  for (const alias of ["none", "off", " NONE ", " oFF "]) {
    expect(
      resolveOpenAICompatibleEffortTiers({ thinkingLevelMap: { high: alias } }, "high", tiers),
    ).toMatchObject({ mapped: undefined, disabled: true });
    expect(
      resolveOpenAICompatibleEffortTiers(
        { compat: { reasoningEffortMap: { max: alias }, supportedReasoningEfforts: ["high"] } },
        "high",
        tiers,
        "max",
      ),
    ).toEqual({
      acceptsEdit: expect.any(Function),
      clearsEffort: expect.any(Function),
      keepsThinking: expect.any(Function),
      switchDisabled: expect.any(Function),
      applySwitch: expect.any(Function),
      mapped: undefined,
      disabled: true,
      allowed: ["high"],
      declared: true,
    });
  }
});

it("preserves an explicit proxy switch without a format and checks edited tiers independently", () => {
  for (const extra_body of [{ enable_thinking: false }, { reasoning: { enabled: false } }]) {
    const plan = resolveOpenAICompatibleEffortTiers(
      { compat: { supportedReasoningEfforts: ["low", "high"] } },
      "off",
      ["high", "max"],
      "off",
      { extra_body },
    );
    const payload = {};
    expect(plan.configuredSwitch).toBe(false);
    plan.applySwitch(payload, false);
    expect(payload).toEqual(extra_body);
    expect(plan.switchDisabled(payload)).toBe(true);
    plan.applySwitch(payload, true);
    expect(plan.switchDisabled(payload)).toBe(false);
    expect(plan.allowed).toEqual(["high"]);
    expect(plan.acceptsEdit("low")).toBe(true);
    expect(plan.acceptsEdit("max")).toBe(false);
  }
});

it.each(["openrouter", "together"] as const)(
  "keeps unrelated %s reasoning options when enforcing a configured switch",
  (thinkingFormat) => {
    for (const enabled of [true, false]) {
      const plan = resolveOpenAICompatibleEffortTiers(
        { compat: { thinkingFormat, supportedReasoningEfforts: ["low"] } },
        "high",
        ["high"],
        "high",
        { extra_body: { reasoning: { enabled, exclude: false } } },
      );
      for (const effort of ["low", "max"]) {
        const original = Object.freeze({
          exclude: true,
          enabled: !enabled,
          effort,
          max_tokens: 1024,
        });
        const payload = { reasoning: original };
        plan.applySwitch(payload, enabled);
        expect(payload.reasoning).toEqual({
          enabled,
          exclude: true,
          ...(enabled ? { max_tokens: 1024 } : {}),
          ...(enabled && effort === "low" ? { effort } : {}),
        });
      }
    }
  },
);

it.each(["configured", "encoded"])(
  "keeps a %s template effort only for an enabled switch and an admitting account",
  (source) => {
    const tiers = ["low", "high", "xhigh"] as const;
    const template = Object.freeze({ reasoning_effort: "low", preserve_thinking: false });
    for (let mask = 0; mask < 1 << tiers.length; mask++) {
      const supportedReasoningEfforts = tiers.filter((_, i) => mask & (1 << i));
      const plan = resolveOpenAICompatibleEffortTiers(
        { compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts } },
        "high",
        tiers,
        "high",
        source === "configured" ? { chat_template_kwargs: template } : undefined,
      );
      for (const enabled of [true, false]) {
        const payload = { chat_template_kwargs: template };
        plan.applySwitch(payload, enabled);
        expect(payload.chat_template_kwargs).toEqual({
          enable_thinking: enabled,
          preserve_thinking: false,
          ...(enabled && supportedReasoningEfforts.includes("low")
            ? { reasoning_effort: "low" }
            : {}),
        });
      }
    }
  },
);

type AssistantContent = string | Array<Record<string, unknown>>;

function textBlock(text: string) {
  return { type: "text", text };
}

type MessageFixture = Record<string, unknown> & { content?: AssistantContent; stopReason?: string };
type EventFixture = Record<string, unknown> & {
  type: string;
  partial?: MessageFixture;
  message?: MessageFixture;
  error?: MessageFixture;
};

function completeAssistantMessage(value: MessageFixture, fallbackStopReason = "stop") {
  return {
    ...value,
    role: "assistant",
    content: typeof value.content === "string" ? [textBlock(value.content)] : (value.content ?? []),
    api: "openai-completions",
    provider: "test",
    model: "test-model",
    usage: createZeroUsageFixture(),
    stopReason: value.stopReason ?? fallbackStopReason,
    timestamp: 1,
  };
}

function completeStreamEvent(event: EventFixture) {
  const requiresPartial = !["text_delta", "done", "error"].includes(event.type);
  return {
    ...event,
    ...(event.partial || requiresPartial
      ? { partial: completeAssistantMessage(event.partial ?? { content: [] }) }
      : {}),
    ...(event.message
      ? { message: completeAssistantMessage(event.message, String(event.reason)) }
      : {}),
    ...(event.error ? { error: completeAssistantMessage(event.error, "error") } : {}),
  };
}

function thinkingBlock(thinking = "Need file contents.") {
  return { type: "thinking", thinking };
}
function thinkingDelta(content: Array<Record<string, unknown>>, contentIndex: number) {
  return {
    type: "thinking_delta",
    contentIndex,
    delta: "Need file contents.",
    partial: { content },
  };
}
function payloadStream(payload: Record<string, unknown>): StreamFn {
  return (model, _context, options) => {
    options?.onPayload?.(payload as never, model as never);
    return {} as ReturnType<StreamFn>;
  };
}
function prefillPayload(type: string) {
  return {
    thinking: { type },
    messages: [
      { role: "user", content: "Return JSON." },
      { role: "assistant", content: "{" },
    ],
  };
}

function expectEventTypes(events: StreamEvent[], types: string) {
  expect(events.map((event) => event.type)).toEqual(types.split(" "));
}

function textDelta(delta: string) {
  return { type: "text_delta", contentIndex: 0, delta };
}

function doneEvent(content: AssistantContent, reason = "stop") {
  return {
    type: "done",
    reason,
    message: completeAssistantMessage({ content, stopReason: reason }),
  };
}

function errorEvent(error: MessageFixture, partial?: MessageFixture) {
  return {
    type: "error",
    reason: "error",
    ...(partial ? { partial: completeAssistantMessage(partial, "error") } : {}),
    error: completeAssistantMessage(error, "error"),
  };
}

const streamTestModel = makeProviderModelFixture<"openai-completions">({
  id: "test-model",
  name: "Test Model",
  api: "openai-completions",
  provider: "test",
  baseUrl: "https://example.test/v1",
  contextWindow: 8_192,
  maxTokens: 1_024,
}) satisfies Model<"openai-completions">;

function localModel(id: string, compat?: Model<"openai-completions">["compat"]) {
  return {
    ...streamTestModel,
    provider: "lmstudio",
    id,
    baseUrl: "http://127.0.0.1:1234/v1",
    reasoning: true,
    ...(compat ? { compat } : {}),
  };
}
const lmstudioBareModel = localModel("qwen3-8b-instruct");
const lmstudioBinaryModel = localModel("google/gemma-4-26b-a4b-qat", {
  supportsReasoningEffort: true,
  supportedReasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
  reasoningEffortMap: { off: "none", none: "none", adaptive: "xhigh", max: "xhigh" },
});

function createPayloadCapture(initialReasoningEffort?: string) {
  const payloads: Array<Record<string, unknown>> = [];
  const baseStreamFn: StreamFn = (model, _context, options) => {
    const payload: Record<string, unknown> = { model: model.id };
    if (initialReasoningEffort !== undefined) {
      payload.reasoning_effort = initialReasoningEffort;
    }
    options?.onPayload?.(payload, model);
    payloads.push(structuredClone(payload));
    return createAssistantMessageEventStream();
  };
  return { baseStreamFn, payloads };
}

async function collectEvents(events: EventFixture[]): Promise<StreamEvent[]> {
  const outputSource = createAssistantMessageEventStream();
  queueMicrotask(() => {
    for (const event of events) {
      outputSource.push(completeStreamEvent(event) as never);
    }
    outputSource.end();
  });
  const wrapped = toolCallWrapper(() => outputSource);
  const stream = await wrapped(streamTestModel, { tools: [{ name: "read" }] } as never, {});
  const output: StreamEvent[] = [];
  for await (const event of stream as AsyncIterable<unknown>) {
    output.push(event as StreamEvent);
  }
  return output;
}

async function nextEvent(iterator: AsyncIterator<unknown>, label: string): Promise<StreamEvent> {
  const result = await Promise.race([
    iterator.next(),
    new Promise<"timed out">((resolve) => {
      setTimeout(() => resolve("timed out"), 50);
    }),
  ]);
  if (result === "timed out") {
    throw new Error(`timed out waiting for ${label}`);
  }
  expect(result.done).toBe(false);
  return result.value as StreamEvent;
}

it("transforms checkpoints and final results while preserving sparse deltas", async () => {
  const partial: AssistantMessage = {
    role: "assistant",
    api: "openai-completions",
    provider: "test",
    model: "test-model",
    content: [],
    usage: createZeroUsageFixture(),
    stopReason: "stop",
    timestamp: 1,
  };
  const final: AssistantMessage = { ...partial, usage: createZeroUsageFixture() };
  const source = createAssistantMessageEventStream();
  source.push({ type: "start", partial });
  source.push({ type: "text_delta", contentIndex: 0, delta: "reply" });
  source.push({ type: "done", reason: "stop", message: final });
  source.end();
  const stream = transformMessages(source, (message) => {
    message.usage.cacheTelemetry = { state: "available" };
  });
  const eventTypes: string[] = [];
  for await (const event of stream) {
    eventTypes.push(event.type);
    if (event.type === "text_delta") {
      expect(event).toEqual({ type: "text_delta", contentIndex: 0, delta: "reply" });
    }
  }
  expect(eventTypes).toEqual(["start", "text_delta", "done"]);
  expect(partial.usage.cacheTelemetry).toEqual({ state: "available" });
  expect(final.usage.cacheTelemetry).toEqual({ state: "available" });
  expect((await stream.result()).usage.cacheTelemetry).toEqual({ state: "available" });
});

it.each([undefined, false, true])(
  "opts into error transforms only when requested: %s",
  async (includeError) => {
    const error: AssistantMessage = {
      role: "assistant",
      api: "openai-completions",
      provider: "test",
      model: "upstream",
      content: [],
      usage: createZeroUsageFixture(),
      stopReason: "error",
      timestamp: 1,
      errorMessage: "original failure",
    };
    const source = createAssistantMessageEventStream();
    const event = { type: "error", reason: "error", error } as const;
    source.push(event);
    const originalIterator = source[Symbol.asyncIterator]();
    const returned = { done: true, value: undefined } as const;
    const returnIterator = vi.fn(async () => returned);
    const throwIterator = vi.fn(async (reason: unknown) => {
      throw reason;
    });
    originalIterator.return = returnIterator;
    originalIterator.throw = throwIterator;
    vi.spyOn(source, Symbol.asyncIterator).mockReturnValue(originalIterator);
    const wrapped = transformMessages(
      source,
      (message) => {
        message.model = "catalog";
      },
      includeError === undefined ? undefined : { includeError },
    );
    expect(wrapped).toBe(source);
    const iterator = wrapped[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe(event);
    expect(event.error).toBe(error);
    expect(error.model).toBe(includeError ? "catalog" : "upstream");
    expect(error.errorMessage).toBe("original failure");
    const reason = Object.freeze({ reason: "original cleanup" });
    await expect(iterator.throw?.(reason)).rejects.toBe(reason);
    expect(throwIterator).toHaveBeenCalledWith(reason);
    expect(await iterator.return?.()).toBe(returned);
    expect(returnIterator).toHaveBeenCalledOnce();
  },
);

it("defaults tool_stream on when absent", () => {
  expect(toolStreamParams()).toEqual({ tool_stream: true });
  expect(toolStreamParams({ fastMode: true })).toEqual({
    fastMode: true,
    tool_stream: true,
  });
});

it("preserves explicit tool_stream values", () => {
  const enabled = { tool_stream: true, fastMode: true };
  const disabled = { tool_stream: false, fastMode: true };

  expect(toolStreamParams(enabled)).toBe(enabled);
  expect(toolStreamParams(disabled)).toBe(disabled);
});

it.each([
  { thinkingLevel: undefined, options: {}, enabled: true },
  { thinkingLevel: "off", options: { reasoning: { effort: "off" } }, enabled: true },
] as const)(
  "resolves thinking $thinkingLevel with request $options to $enabled",
  ({ thinkingLevel, options, enabled }) => {
    expect(thinkingEnabled({ thinkingLevel, options: options as never })).toBe(enabled);
  },
);

it.each([true, false])("preserves kwargs when present, enabled=%s", (enabled) => {
  const payload: Record<string, unknown> = enabled
    ? { chat_template_kwargs: { custom_flag: "keep", preserve_thinking: false } }
    : {};
  setQwenThinking(payload, enabled);
  expect(payload).toEqual({
    chat_template_kwargs: enabled
      ? { custom_flag: "keep", preserve_thinking: false, enable_thinking: true }
      : { enable_thinking: false, preserve_thinking: true },
  });
});
it.each([{ max_tokens: 256 }, { effort: "low", summary: "auto" }])(
  "preserves explicit %j controls",
  (reasoning) => {
    const payload = { reasoning_effort: "high", reasoning };
    normalizeReasoning(payload, "high");
    expect(payload).toEqual({ reasoning });
  },
);

it("keeps configured replay messages intact across disabled and enabled requests", () => {
  const retained = Object.freeze({ role: "assistant", reasoning_content: "keep" });
  const plain = Object.freeze({ role: "assistant", content: "text" });
  const messages = Object.freeze([retained, plain]);
  const first = { messages };
  normalizeReplay(first, { thinkingEnabled: false });
  expect(first.messages[0]).not.toHaveProperty("reasoning_content");
  expect(first.messages[1]).toBe(plain);
  const next = { messages };
  normalizeReplay(next, { thinkingEnabled: true });
  expect(next.messages[0]).toBe(retained);
  expect(next.messages[0]).toHaveProperty("reasoning_content", "keep");
  expect(next.messages[1]).toHaveProperty("reasoning_content", "");
  expect(plain).not.toHaveProperty("reasoning_content");
  normalizeReplay(next, { thinkingEnabled: false });
  expect(retained.reasoning_content).toBe("keep");
});

it("honors provider-owned tool-call replay selection", () => {
  const payload = {
    messages: [
      { role: "assistant", content: "plain" },
      { role: "assistant", tool_calls: [{ id: "call_1" }] },
    ],
  };

  normalizeReplay(payload, {
    thinkingEnabled: true,
    shouldBackfillAssistantMessage: (message) => Array.isArray(message.tool_calls),
  });

  expect(payload.messages).toEqual([
    { role: "assistant", content: "plain" },
    { role: "assistant", tool_calls: [{ id: "call_1" }], reasoning_content: "" },
  ]);
});

it("normalizes nullable reasoning for providers requiring string replay", () => {
  const payload = {
    messages: [
      { role: "assistant", reasoning_content: null },
      { role: "assistant", reasoning_content: undefined },
    ],
  };

  normalizeReplay(payload, {
    thinkingEnabled: true,
    replaceNullReasoningContent: true,
  });

  expect(payload.messages).toEqual([
    { role: "assistant", reasoning_content: "" },
    { role: "assistant", reasoning_content: "" },
  ]);
});

it("strips disabled reasoning with assistant-only policy", () => {
  const payload = {
    messages: [
      { role: "user", reasoning_content: "preserve user" },
      { role: "assistant", reasoning_content: "remove assistant" },
      { role: "tool", reasoning_content: "preserve tool" },
    ],
  };
  normalizeReplay(payload, {
    thinkingEnabled: false,
    stripAssistantMessagesOnly: true,
  });

  expect(payload.messages).toEqual([
    { role: "user", reasoning_content: "preserve user" },
    { role: "assistant" },
    { role: "tool", reasoning_content: "preserve tool" },
  ]);
});

it("backfills reasoning_content on every replayed assistant message when thinking is enabled", () => {
  const payload = {
    messages: [
      { role: "user", content: "read file" },
      { role: "assistant", tool_calls: [{ id: "call_1", name: "read" }] },
      { role: "tool", content: "ok" },
      { role: "assistant", content: "done" },
      { role: "assistant", content: "kept", reasoning_content: "native reasoning" },
    ],
  };
  const baseStreamFn = payloadStream(payload);

  const wrapped = deepSeekWrapper({
    baseStreamFn,
    thinkingLevel: "high",
    shouldPatchModel: () => true,
  });
  void wrapped?.({} as never, {} as never, {});

  expect(payload.messages[0]).not.toHaveProperty("reasoning_content");
  expect(payload.messages[1]).toHaveProperty("reasoning_content", "");
  expect(payload.messages[2]).not.toHaveProperty("reasoning_content");
  expect(payload.messages[3]).toHaveProperty("reasoning_content", "");
  expect(payload.messages[4]).toHaveProperty("reasoning_content", "native reasoning");
});

it("calls the underlying stream directly when shouldPatch rejects the model", () => {
  const baseStreamFn = vi.fn<StreamFn>(() => ({}) as ReturnType<StreamFn>);

  const wrapped = patchWrapper(
    baseStreamFn,
    ({ payload }) => {
      payload.unexpected = true;
    },
    { shouldPatch: () => false },
  );
  void wrapped({ id: "model" } as never, { messages: [] } as never, {});

  expect(baseStreamFn).toHaveBeenCalledOnce();
  expect(baseStreamFn.mock.calls[0]?.[2]?.onPayload).toBeUndefined();
});

it("uses per-call thinking before the undefined default", () => {
  const { baseStreamFn, payloads } = createPayloadCapture("high");
  const wrapped = thinkingOffWrapper(baseStreamFn);
  for (const reasoning of ["off", "max", undefined] as const) {
    void wrapped(lmstudioBinaryModel, { messages: [] }, { reasoning });
  }

  expect(payloads.map((payload) => payload.reasoning_effort)).toEqual(["none", "high", "high"]);
});

it.each([
  ["no disabled effort", lmstudioBareModel, "high"],
  ["no effort sent", lmstudioBinaryModel, undefined],
] as const)("omits reasoning_effort with %s", (_name, model, initialEffort) => {
  const { baseStreamFn, payloads } = createPayloadCapture(initialEffort);
  const wrapped = thinkingOffWrapper(baseStreamFn, "off");
  void wrapped(model, { messages: [] }, {});
  expect(payloads[0]).not.toHaveProperty("reasoning_effort");
});

it("does not promote complete-looking text tool calls after a length stop", async () => {
  const rawToolText = '[tool:read] {"path":"/tmp/file.txt"}';
  const events = await collectEvents([doneEvent(rawToolText, "length")]);

  expectEventTypes(events, "done");
  expect(events.at(-1)).toMatchObject({
    reason: "length",
    message: { content: [textBlock(rawToolText)], stopReason: "length" },
  });
});

it("flushes false-positive buffered prefixes around interleaved events in source order", async () => {
  const firstText = "[tool:re";
  const secondText = " not a call";
  const events = await collectEvents([
    textDelta(firstText),
    thinkingDelta([textBlock(firstText), thinkingBlock()], 1),
    textDelta(secondText),
    doneEvent([textBlock(`${firstText}${secondText}`), thinkingBlock()]),
  ]);

  expectEventTypes(events, "text_delta thinking_delta text_delta done");
  expect(events[0]).toHaveProperty("delta", firstText);
  expect(events[1]).toHaveProperty("partial.content", [textBlock(firstText), thinkingBlock()]);
  expect(events[2]).toHaveProperty("delta", secondText);
});

it("keeps possible tool-call text buffered across interleaved non-text events", async () => {
  const rawToolText = "[tool:read]\n<parameter=path>\nsrc/index.ts\n</parameter>\n</function>";
  const events = await collectEvents([
    { type: "text_delta", contentIndex: 1, delta: rawToolText },
    thinkingDelta([thinkingBlock(), textBlock(rawToolText)], 0),
    doneEvent([thinkingBlock(), textBlock(rawToolText)]),
  ]);

  expectEventTypes(events, "start thinking_delta toolcall_start toolcall_delta toolcall_end done");
  expect(events[1]).toHaveProperty("partial.content", [
    thinkingBlock(),
    expect.objectContaining({ type: "toolCall", name: "read" }),
  ]);
  expect(JSON.stringify(events)).not.toContain(rawToolText);
});

it("scrubs compacted error partials when an emoji crosses the safe prefix boundary", async () => {
  const toolPrefix = "[tool:read]\n<parameter=path>\n";
  const emojiIndex = 255_999;
  const firstChunk = `${toolPrefix}${"x".repeat(emojiIndex - toolPrefix.length)}😀${"y".repeat(70_000)}`;
  const secondChunk = "z".repeat(70_000);
  const rawToolText = firstChunk + secondChunk;
  const events = await collectEvents([
    textDelta(firstChunk),
    textDelta(secondChunk),
    errorEvent(
      { content: [textBlock(rawToolText)], errorMessage: "stream failed" },
      { content: [textBlock(rawToolText)] },
    ),
  ]);

  expectEventTypes(events, "error");
  expect(events[0]).toHaveProperty("partial.content", [textBlock("")]);
  expect(events[0]).toHaveProperty("error.content", []);
  expect(JSON.stringify(events)).not.toContain("[tool:read]");
});

it("scrubs mixed under-cap calls from multi-block errors without partials", async () => {
  const rawCall = "<function=read></function>";
  const visibleText = "Visible answer before the stream error.";
  const rawText = `${rawCall}\n${visibleText}`;
  const events = await collectEvents([
    textDelta(rawText),
    errorEvent({
      role: "assistant",
      content: [textBlock(rawCall), textBlock(visibleText)],
      message: "stream failed",
    }),
  ]);

  expectEventTypes(events, "text_delta error");
  expect(events[0]).toHaveProperty("delta", visibleText);
  expect(events[1]).toHaveProperty("error.content", [textBlock(visibleText)]);
  expect(JSON.stringify(events)).not.toContain("<function=read>");
});

it("promotes split zero-argument XML function calls without leaking partials", async () => {
  const source = createAssistantMessageEventStream();
  const wrapped = toolCallWrapper(() => source);
  const stream = await wrapped(
    streamTestModel,
    {
      messages: [],
      tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    } as never,
    {},
  );
  const iterator = stream[Symbol.asyncIterator]();
  const rawToolText = ["<function=read>", "</function>"].join("\n");

  try {
    source.push(completeStreamEvent({ type: "start", partial: { content: [] } }) as never);
    expect((await nextEvent(iterator, "start")).type).toBe("start");

    let streamedText = "";
    for (const delta of ["<", "function=read>\n</func", "tion>"]) {
      streamedText += delta;
      source.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        partial: { role: "assistant", content: [{ type: "text", text: streamedText }] },
      } as never);
    }
    source.push(doneEvent([textBlock(rawToolText)]) as never);

    const events = [
      await nextEvent(iterator, "zero-argument tool-call start"),
      await nextEvent(iterator, "zero-argument tool-call arguments"),
      await nextEvent(iterator, "zero-argument tool-call end"),
      await nextEvent(iterator, "zero-argument done event"),
    ];
    expectEventTypes(events, "toolcall_start toolcall_delta toolcall_end done");
    expect(events[1]).toMatchObject({ delta: "{}" });
    expect(events[3]).toMatchObject({
      reason: "toolUse",
      message: {
        content: [{ type: "toolCall", name: "read", arguments: {} }],
        stopReason: "toolUse",
      },
    });
    expect(JSON.stringify(events)).not.toContain("<function");
    expect(JSON.stringify(events)).not.toContain("</function>");
  } finally {
    source.end();
    await iterator.return?.();
  }
});

it.each([
  { content: [{ type: "tool_use", id: "toolu_1", name: "Read" }] },
  { content: [{ type: "toolCall", id: "call_1", name: "Read" }] },
  { tool_calls: [{ id: "call_1", name: "Read" }] },
])("preserves assistant tool-use turns in %j", (message) => {
  const payload = {
    thinking: { type: "adaptive" },
    messages: [{ role: "assistant", ...message }],
  };
  expect(stripPrefill(payload)).toBe(0);
});
it("keeps assistant prefill when Anthropic thinking is disabled", () => {
  const payload = prefillPayload("disabled");

  expect(stripPrefill(payload)).toBe(0);
  expect(payload.messages).toHaveLength(2);
});

it("reports stripped assistant prefill count", () => {
  const payload = prefillPayload("enabled");
  let strippedCount = 0;
  const baseStreamFn = payloadStream(payload);

  const wrapped = prefillWrapper(
    baseStreamFn,
    (stripped) => {
      strippedCount = stripped;
    },
    { shouldPatch: ({ model }) => model.api === "anthropic-messages" },
  );
  void wrapped({ api: "anthropic-messages" } as never, {} as never, {});

  expect(payload.messages).toEqual([{ role: "user", content: "Return JSON." }]);
  expect(strippedCount).toBe(1);
});
