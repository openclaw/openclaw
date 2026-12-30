import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  providerRequestObservation,
  providerSnapshotText,
  type ProviderRequestObservation,
} from "@openclaw/ai/internal/shared";
import { notifyProviderStreamOpened } from "@openclaw/ai/transports";
import { getAssistantEventTimes, setStreamTimingInterest } from "@openclaw/llm-core/event-stream";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
} from "openclaw/plugin-sdk/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeLlmRuntime } from "../../../../packages/ai/src/stream.js";
import { prepareModelRequestBody } from "../../../../packages/ai/src/transports/model-request-body.js";
import { processResponsesStream } from "../../../../packages/ai/src/transports/openai-responses-stream-internal.js";
import { collect as collectStream } from "../../../../test/helpers/async-iterable.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import {
  onInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../../../infra/diagnostic-trace-propagation.js";
import { flushDiagnosticsTimeline } from "../../../infra/diagnostics-timeline.js";
import { getModelTransportContext } from "../../../llm/model-transport-context.js";
import { createOpenCodeResponsesStreamWrapper } from "../../../llm/providers/stream-wrappers/opencode-responses.js";
import {
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../../../logging/diagnostic-run-activity.js";
import { resetDiagnosticSessionStateForTest } from "../../../logging/diagnostic-session-state.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../../plugins/hooks.test-fixtures.js";
import { attachModelProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { forceFullGc } from "../../../test-utils/retention.js";
import { wrapStreamFnTextTransforms } from "../../plugin-text-transforms.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { log } from "../logger.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "./attempt-tool-call-text-promotion.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const modelFixture = { provider: "openai", model: "gpt-5.4", api: "openai-responses" };
function responsesModel(id = "synthetic", provider = "synthetic") {
  return makeProviderModelFixture({
    id,
    provider,
    api: "openai-responses",
    baseUrl: "https://example.invalid",
  });
}
function wrap(
  streamFn: StreamFn,
  context: Partial<Parameters<typeof wrapStreamFnWithDiagnosticModelCallEvents>[1]> = {},
) {
  return wrapStreamFnWithDiagnosticModelCallEvents(streamFn, {
    runId: "run-1",
    ...modelFixture,
    trace: createDiagnosticTraceContext(),
    nextCallId: () => "call-1",
    ...context,
  });
}
function completedStream(
  content: NonNullable<Parameters<typeof makeAssistantMessageFixture>[0]>["content"] = [],
  stopReason: "stop" | "error" = "stop",
) {
  const stream = createAssistantMessageEventStream();
  stream.end(
    makeAssistantMessageFixture({
      stopReason,
      errorMessage: undefined,
      content,
    }),
  );
  return stream;
}
function wrapTextOutput(
  payload: object,
  delta: string,
  assistant: ReturnType<typeof makeAssistantMessageFixture>,
  terminal: AssistantMessageEvent,
) {
  return wrap(async (model, _context, options) => {
    await options?.onPayload?.(payload, model);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "text_delta", contentIndex: 0, delta, partial: assistant });
    stream.push(terminal);
    stream.end(assistant);
    return stream;
  });
}
function requireRequestObservation(options: Parameters<StreamFn>[2]) {
  const request = providerRequestObservation.get(options);
  if (!request) {
    throw new Error("missing request observation");
  }
  return request;
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _ of stream) {
  }
}
async function collect(run: () => Promise<void>) {
  const events: DiagnosticEventPayload[] = [];
  const stop = onInternalDiagnosticEvent((event) => {
    if (event.type.startsWith("model.call.")) {
      events.push(event);
    }
  });
  try {
    await run();
    await waitForDiagnosticEventsDrained();
    return events;
  } finally {
    stop();
  }
}
async function timeline(run: () => Promise<void>, flag: string | null = "1") {
  const timelinePath = join(tempDirs.make("openclaw-provider-timeline-"), "timeline.jsonl");
  await withEnvAsync(
    { OPENCLAW_DIAGNOSTICS: flag ?? undefined, OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timelinePath },
    run,
  );
  flushDiagnosticsTimeline();
  return readFileSync(timelinePath, "utf8")
    .trim()
    .split("\n")
    .map((line: string): Record<string, unknown> => JSON.parse(line));
}
function hooks() {
  const started = vi.fn();
  const ended = vi.fn();
  initializeGlobalHookRunner(
    createHookRunnerWithRegistry([
      { hookName: "model_call_started", handler: started },
      { hookName: "model_call_ended", handler: ended },
    ]).registry,
  );
  return { started, ended };
}

async function completeSuppressedReasoning(params: {
  stopReason?: "stop" | "error";
  iterate?: boolean;
  sessionId?: string | null;
  sessionKey?: string;
  model?: string;
  suppressed?: boolean;
  reasoning?: boolean;
}) {
  const stopReason = params.stopReason ?? "stop";
  const message = makeAssistantMessageFixture({
    provider: "wire-provider",
    model: "wire-model",
    stopReason,
    content: stopReason === "stop" ? [{ type: "text", text: "Visible answer" }] : [],
    diagnostics:
      params.suppressed === false ? [] : [{ type: "reasoning_suppressed", timestamp: 1 }],
  });
  const source: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    if (params.iterate) {
      stream.push(
        stopReason === "error"
          ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: "stop", message },
      );
    }
    stream.end(message);
    return stream;
  };
  const model = makeProviderModelFixture({
    api: "ollama",
    provider: "ollama",
    id: params.model ?? "qwen3:4b",
    baseUrl: "http://localhost:11434",
    reasoning: params.reasoning ?? false,
  });
  const stream = await wrap(source, {
    ...(params.sessionId === null ? {} : { sessionId: params.sessionId ?? "session-1" }),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    provider: model.provider,
    model: model.id,
  })(model, { messages: [] });
  if (params.iterate) {
    for await (const _ of stream) {
    }
  }
  expect(await stream.result()).toEqual(message);
}

describe("model diagnostic lifecycle", () => {
  it.each(["completed", "failed"] as const)(
    "releases request callbacks from retained transport frames after %s requests",
    async (outcome) => {
      async function settleRequest() {
        const owner = { callId: "retention:1" };
        let retainedFrame: ReturnType<typeof AsyncLocalStorage.snapshot> | undefined;
        const failure = new Error("provider failed");
        const response = await wrap(
          () => {
            retainedFrame = AsyncLocalStorage.snapshot();
            return {
              async *[Symbol.asyncIterator]() {},
              async result() {
                if (outcome === "failed") {
                  throw failure;
                }
                return makeAssistantMessageFixture();
              },
            };
          },
          { nextCallId: () => owner.callId },
        )({} as never, { messages: [] });
        const context = retainedFrame!(getModelTransportContext)!;
        expect(context.onRateLimitWait).toBeTypeOf("function");
        context.onRateLimitWait!(Date.now() + 1_000)();
        if (outcome === "failed") {
          await expect(response.result()).rejects.toBe(failure);
        } else {
          await response.result();
        }
        return { frame: retainedFrame!, owner: new WeakRef(owner) };
      }
      const completed = await Promise.all(Array.from({ length: 20 }, settleRequest));
      const control = new WeakRef({});
      await nextTurn();
      forceFullGc();
      expect(control.deref()).toBeUndefined();
      expect(completed.filter(({ owner }) => owner.deref())).toHaveLength(0);
      expect(completed[0]!.frame(getModelTransportContext)).toMatchObject({
        requestId: "retention:1",
        onRateLimitWait: undefined,
      });
    },
  );

  beforeEach(() => {
    resetDiagnosticEventsForTest();
    resetDiagnosticSessionStateForTest();
    resetDiagnosticRunActivityForTest();
    startDiagnosticRunActivityTracking();
    resetGlobalHookRunner();
  });
  afterEach(() => {
    flushDiagnosticsTimeline();
    resetDiagnosticEventsForTest();
    resetDiagnosticSessionStateForTest();
    resetGlobalHookRunner();
    resetDiagnosticRunActivityForTest();
    vi.restoreAllMocks();
  });

  it.each([
    { terminal: "done", responseModel: " routed/model ", expected: "routed/model" },
    { terminal: "error", responseModel: "routed/model", expected: "routed/model" },
    { terminal: "result", responseModel: "routed/model", expected: "routed/model" },
    { terminal: "done", responseModel: undefined, expected: undefined },
    { terminal: "done", responseModel: "  ", expected: undefined },
  ] as const)(
    "observes $terminal response model $responseModel without changing requested identity",
    async ({ terminal, responseModel, expected }) => {
      const stopReason = terminal === "error" ? "error" : "stop";
      const message = makeAssistantMessageFixture({ stopReason, responseModel });
      const source: StreamFn = () => ({
        async *[Symbol.asyncIterator]() {
          if (terminal === "done") {
            yield { type: "done", reason: "stop", message } as const;
          } else if (terminal === "error") {
            yield { type: "error", reason: "error", error: message } as const;
          }
        },
        result: async () =>
          terminal === "result" ? message : makeAssistantMessageFixture({ stopReason }),
      });
      const events = await collect(async () => {
        const result = await wrap(source)(
          responsesModel("gpt-5.4", "openai"),
          { messages: [] },
          {},
        );
        if (terminal === "result") {
          await result.result();
        } else {
          await drain(result);
        }
      });
      expect(events).toHaveLength(2);
      expect(events[0]).not.toHaveProperty("responseModel");
      expect(events[1]).toMatchObject({
        type: terminal === "error" ? "model.call.error" : "model.call.completed",
        model: "gpt-5.4",
        ...(expected ? { responseModel: expected } : {}),
      });
      if (!expected) {
        expect(events[1]).not.toHaveProperty("responseModel");
      }
    },
  );

  it.each([
    "throw",
    "promise rejection",
    "iterator failure",
    "iterator factory failure",
    "result rejection",
    "resolved stream setup failure",
  ] as const)(
    "finishes request activity once after %s without admitting cache usage",
    async (kind) => {
      const failure = new Error("Synthetic provider failure");
      const onFinished = vi.fn();
      const onTerminal = vi.fn();
      const onSucceeded = vi.fn();
      const context = { nextCallId: () => "call-1", onFinished, onTerminal, onSucceeded };
      const source = () => {
        if (kind === "throw") {
          throw failure;
        }
        if (kind === "promise rejection") {
          return Promise.reject(failure);
        }
        if (kind === "iterator failure") {
          return {
            result: async () => makeAssistantMessageFixture(),
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  throw failure;
                },
              };
            },
          };
        }
        if (kind === "iterator factory failure") {
          return {
            result: async () => makeAssistantMessageFixture(),
            [Symbol.asyncIterator]() {
              throw failure;
            },
          };
        }
        if (kind === "result rejection") {
          return Object.assign((async function* () {})(), {
            result: async () => {
              throw failure;
            },
          });
        }
        if (kind === "resolved stream setup failure") {
          return Promise.resolve({
            async *[Symbol.asyncIterator]() {},
            get result() {
              throw failure;
            },
          });
        }
        throw new Error("Unexpected stream fixture");
      };
      const wrapped = wrap(source as unknown as StreamFn, context);
      let caught: unknown;
      try {
        const response = await wrapped({} as never, { messages: [] });
        await drain(response);
        if (kind === "result rejection") {
          await response.result();
        }
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(onFinished).toHaveBeenCalledExactlyOnceWith("call-1");
      expect(onTerminal).not.toHaveBeenCalled();
      expect(onSucceeded).not.toHaveBeenCalled();
    },
  );

  it.each(["stop", "error"] as const)(
    "notifies terminal %s once after deferred EOF settlement",
    async (stopReason) => {
      const onTerminal = vi.fn();
      const onSucceeded = vi.fn();
      const onFinished = vi.fn();
      const source = completedStream([{ type: "text", text: "Done." }], stopReason);
      const wrapped = wrap(() => source, {
        agentId: "agent-1",
        onTerminal,
        onSucceeded,
        onFinished,
      });
      const events = await collect(async () => {
        const response = await wrapped({} as never, { messages: [] });
        await drain(response);
        expect(onTerminal).not.toHaveBeenCalled();
        expect(onSucceeded).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
        await response.result();
        await response.result();
        await drain(response);
      });
      expect(onTerminal).toHaveBeenCalledOnce();
      expect(onFinished).toHaveBeenCalledExactlyOnceWith("call-1");
      expect(onSucceeded).toHaveBeenCalledTimes(stopReason === "stop" ? 1 : 0);
      expect(events.map((event) => event.type)).toEqual([
        "model.call.started",
        stopReason === "stop" ? "model.call.completed" : "model.call.error",
      ]);
      expect(events).toMatchObject([{ agentId: "agent-1" }, { agentId: "agent-1" }]);
    },
  );

  it.each(["done", "end", "recovered", "missing"] as const)(
    "uses confirmed registered chat stop: %s",
    async (mode) => {
      const start = 1_800_000_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const model = responsesModel();
      const runtime = createNodeLlmRuntime();
      const message = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "kept" }],
      });
      const provide = () => {
        const producer = createAssistantMessageEventStream();
        clock.mockReturnValue(start + 60);
        producer.push({ type: "text_delta", contentIndex: 0, delta: "kept" });
        clock.mockReturnValue(start + 100);
        if (mode === "done") {
          producer.push({ type: "done", reason: "stop", message });
        } else if (mode === "end") {
          producer.end(message);
        } else {
          producer.end(
            mode === "recovered"
              ? { ...message, stopReason: "error", errorMessage: "recovered" }
              : undefined,
          );
        }
        producer.result = async () => {
          clock.mockReturnValue(start + 750);
          return message;
        };
        return producer;
      };
      runtime.registry.registerApiProvider({
        api: model.api,
        stream: provide,
        streamSimple: provide,
      });
      const calls = await collect(async () => {
        const stream = await wrap(() => runtime.streamSimple(model, { messages: [] }))(model, {
          messages: [],
        });
        const events = await collectStream(stream);
        expect(events[0]).toMatchObject({ type: "text_delta", delta: "kept" });
        expect(await stream.result()).toBe(message);
      });
      expect(calls[1]).toMatchObject({
        type: "model.call.completed",
        timeToFirstTokenMs: 60,
        durationMs: 750,
      });
      if (mode === "done" || mode === "end") {
        expect(calls[1]).toHaveProperty("generationDurationMs", 40);
      } else {
        expect(calls[1]).not.toHaveProperty("generationDurationMs");
      }
    },
  );

  it.each([
    { type: "text_delta", terminal: true },
    { type: "thinking_delta", terminal: true },
    { type: "toolcall_delta", terminal: true },
    { type: "text_delta", terminal: false },
  ] as const)(
    "times the first nonempty $type separately from metadata, backoff and settlement (terminal=$terminal)",
    async ({ terminal, ...kind }) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const toolDelta = kind.type === "toolcall_delta";
      const partial = makeAssistantMessageFixture(
        toolDelta
          ? {
              stopReason: "toolUse",
              content: [{ type: "toolCall", id: "call", name: "read", arguments: { q: "ab" } }],
            }
          : { stopReason: "stop" },
      );
      const source: StreamFn = async (model, _context, options) => {
        await options?.onResponse?.({ status: 429, headers: {} }, model);
        const resume = getModelTransportContext()?.onRateLimitWait?.(now + 15);
        now += 15;
        resume?.();
        await options?.onResponse?.(
          { status: 200, headers: { "content-type": "text/event-stream" } },
          model,
        );
        return {
          async *[Symbol.asyncIterator]() {
            now += 5;
            yield { type: "start", partial } as const;
            yield { ...kind, contentIndex: 0, delta: "", partial };
            now += 40;
            yield { ...kind, contentIndex: 0, delta: toolDelta ? '{"q":"a' : "a", partial };
            now += 30;
            yield {
              ...kind,
              contentIndex: 0,
              delta: toolDelta ? 'b"}' : "b",
              partial,
              buffered: true,
            };
            if (terminal) {
              now += 10;
              yield {
                type: "done",
                reason: toolDelta ? "toolUse" : "stop",
                message: partial,
              } as const;
            }
          },
          async result() {
            now += 50;
            return partial;
          },
        };
      };
      const events = await collect(async () => {
        const stream = await wrap(source)(responsesModel(), { messages: [] });
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toMatchObject({
        type: "model.call.completed",
        durationMs: terminal ? 150 : 140,
        timeToFirstByteMs: 20,
        timeToFirstTokenMs: 60,
        retryEvents: [
          { kind: "backoff", timestamp: 1_800_000_000_000, delayMs: 15 },
          { kind: "retry", timestamp: 1_800_000_000_015, status: 429 },
        ],
      });
      if (terminal) {
        expect(events[1]).toHaveProperty("generationDurationMs", 40);
      } else {
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
    },
  );

  it.each([
    { buffered: true, transform: "none", expected: "firstlast", bound: 30 },
    { buffered: false, transform: "none", expected: "firstlast" },
    {
      buffered: false,
      transform: "retains suffix at a complete fragment boundary",
      rewrite: { from: "first", to: "$&!" },
      remove: "first",
      expected: "!last",
    },
    {
      buffered: false,
      transform: "retains literal match across fragments",
      rewrite: { from: "firstlast", to: "$&!" },
      expected: "firstlast!",
    },
    {
      buffered: false,
      transform: "retains regex match across fragments",
      rewrite: { from: /^firstlast/, to: "$&!" },
      expected: "firstlast!",
    },
    {
      buffered: false,
      transform: "replaces entire literal across fragments",
      rewrite: { from: "firstlast", to: "changed" },
      expected: "changed",
      bound: 60,
    },
    {
      buffered: false,
      transform: "unused later capture",
      rewrite: { from: /^(first)(last)?/, to: "$1" },
      expected: "first",
    },
    {
      buffered: false,
      transform: "unused later named capture",
      rewrite: { from: /^(?<earlier>first)(?<later>last)?/, to: "$<earlier>" },
      expected: "first",
    },
    {
      buffered: false,
      transform: "uses later capture",
      rewrite: { from: /^(first)(last)?/, to: "$2" },
      expected: "last",
      bound: 60,
    },
    {
      buffered: false,
      transform: "lookahead needs later text",
      rewrite: { from: /^first(?=last)/, to: "$$" },
      expected: "$last",
      bound: 60,
    },
    {
      buffered: false,
      transform: "plain replacement needs later text",
      rewrite: { from: /^first(?=last)/, to: "changed" },
      expected: "changedlast",
      bound: 60,
    },
    {
      buffered: false,
      transform: "lookahead satisfied by first fragment",
      rewrite: { from: /^fir(?=st)/, to: "$$" },
      expected: "$stlast",
    },
    {
      buffered: false,
      transform: "replace",
      rewrite: { from: "first", to: "changed" },
      expected: "changedlast",
    },
    {
      buffered: false,
      transform: "remove",
      rewrite: { from: "first", to: "" },
      expected: "last",
      bound: 60,
    },
    {
      buffered: false,
      transform: "overlap",
      rewrite: { from: "<tag>", to: "" },
      first: "first<ta",
      middle: "g>la",
      expected: "firstlast",
    },
    {
      buffered: false,
      transform: "dollar",
      rewrite: { from: "USD ", to: "$$" },
      first: "Price: ",
      middle: "USD ",
      last: "5",
      expected: "Price: $5",
    },
    {
      buffered: false,
      transform: "capture",
      rewrite: { from: /(la)st/, to: "$1" },
      expected: "firstla",
    },
    {
      buffered: false,
      transform: "leading dollar",
      rewrite: { from: "USD ", to: "$$" },
      first: "USD 5",
      expected: "$5last",
    },
    {
      buffered: false,
      transform: "leading capture",
      rewrite: { from: /^(fir)st/, to: "$1" },
      expected: "firlast",
    },
    {
      buffered: false,
      transform: "repeated word",
      rewrite: { from: /^(\s*)(\w+)\s+(?=\2\b)/, to: "$1" },
      first: "the ",
      middle: "the ",
      last: "answer",
      expected: "the answer",
      bound: 60,
    },
    {
      buffered: false,
      transform: "repeated global match",
      rewrite: { from: /(x)?a(?=a)/g, to: "$1" },
      first: "aa",
      middle: "a",
      last: "b",
      expected: "ab",
      bound: 60,
    },
    {
      buffered: false,
      transform: "identical later capture",
      rewrite: { from: /^\w+(?= (\w+))/, to: "$1" },
      first: "go",
      middle: " ",
      last: "go",
      expected: "go go",
      bound: 60,
    },
    {
      buffered: false,
      transform: "growing capture",
      rewrite: { from: /^([^\n]*).*$/s, to: "$1" },
      first: "go",
      middle: " ",
      last: "home",
      expected: "go home",
    },
    { buffered: false, transform: "opencode", expected: "firstlast" },
    { buffered: true, transform: "opencode", expected: "firstlast", bound: 30 },
    {
      buffered: false,
      transform: "later capture before punctuation",
      rewrite: { from: /^Answer: (.*)$/s, to: "$1." },
      first: "Answer: ",
      middle: "ye",
      last: "s",
      expected: "yes.",
      bound: 60,
    },
    {
      buffered: false,
      transform: "nested substitution with no named group",
      rewrite: { from: /(a)/, to: "$<$1>" },
      remove: "$<a>",
      first: "a",
      middle: "X",
      last: "Y",
      expected: "XY",
      bound: 60,
    },
    {
      buffered: false,
      transform: "growing named capture before punctuation",
      rewrite: { from: /^Answer: (?<body>.*)$/s, to: "$<body>." },
      first: "Answer: y",
      middle: "e",
      last: "s",
      expected: "yes.",
    },
  ])(
    "times queued output before consumer backpressure (first buffered=$buffered, transform=$transform)",
    async ({
      buffered,
      transform,
      rewrite,
      remove,
      first = "first",
      middle = "la",
      last = "st",
      expected,
      bound,
    }) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const partial = makeAssistantMessageFixture({ stopReason: "stop" });
      const producer = createAssistantMessageEventStream();
      const events = await collect(async () => {
        let source: StreamFn = () => producer;
        if (rewrite) {
          source = wrapStreamFnTextTransforms({
            streamFn: source,
            output: remove ? [rewrite, { from: remove, to: "" }] : [rewrite],
          });
        } else if (transform === "opencode") {
          source = createOpenCodeResponsesStreamWrapper({
            provider: "opencode",
            modelId: "synthetic",
            streamFn: source,
          });
        }
        const stream = await wrap(source)(responsesModel(), { messages: [] });
        const reader = stream[Symbol.asyncIterator]();
        now += 10;
        producer.push({ type: "start", partial });
        await reader.next();
        now += 20;
        producer.push({
          type: "text_delta",
          contentIndex: 0,
          delta: first,
          ...(buffered ? { buffered: true } : {}),
        });
        now += 10;
        producer.push({ type: "text_delta", contentIndex: 0, delta: middle });
        now += 20;
        producer.push({
          type: "text_delta",
          contentIndex: 0,
          delta: last,
          ...(!buffered && transform !== "remove" ? { buffered: true } : {}),
        });
        now += 10;
        producer.push({ type: "done", reason: "stop", message: partial });
        now += 1000;
        expect((await reader.next()).value).toMatchObject({ delta: expected });
        now += 1000;
        await reader.next();
        await stream.result();
      });
      expect(events[1]).toMatchObject({ durationMs: 2070, timeToFirstByteMs: 10 });
      if (bound !== undefined) {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", bound);
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      } else {
        expect(events[1]).toMatchObject({ timeToFirstTokenMs: 30, generationDurationMs: 40 });
      }
    },
  );

  it.each(["text", "thinking"] as const)(
    "bounds terminal-only %s before a delayed read",
    async (type) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const message = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [type === "text" ? { type, text: "answer" } : { type, thinking: "analysis" }],
      });
      const events = await collect(async () => {
        const producer = createAssistantMessageEventStream();
        const stream = await wrap(() => producer)(responsesModel(), { messages: [] });
        now += 70;
        producer.push({ type: "done", reason: "stop", message });
        now += 1000;
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toMatchObject({ durationMs: 1070, timeToFirstTokenUpperBoundMs: 70 });
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each(["live answer", "result only", "redacted delta", "unredacted text"] as const)(
    "times generated output rather than reasoning placeholders: %s",
    async (mode) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const thinking = "[Reasoning redacted]";
      const partial = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "thinking", thinking, redacted: mode !== "unredacted text" }],
      });
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap(() => source)(responsesModel(), { messages: [] });
        now += 20;
        if (mode === "result only") {
          source.end(partial);
          await stream.result();
          return;
        }
        if (mode === "redacted delta") {
          source.push({ type: "thinking_delta", contentIndex: 0, delta: thinking, partial });
        }
        source.push({ type: "thinking_end", contentIndex: 0, content: thinking, partial });
        now += 40;
        if (mode === "live answer") {
          source.push({ type: "text_delta", contentIndex: 1, delta: "answer" });
        }
        now += 10;
        source.push({ type: "done", reason: "stop", message: partial });
        await drain(stream);
        await stream.result();
      });
      expect(events[1]?.type).toBe("model.call.completed");
      if (mode === "live answer") {
        expect(events[1]).toMatchObject({ timeToFirstTokenMs: 60, generationDurationMs: 10 });
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
      if (mode === "unredacted text") {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 20);
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      }
    },
  );

  it.each(["thinking_end", "text_end", "toolcall_end", "toolcall_start"] as const)(
    "bounds a first %s snapshot before live text",
    async (type) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const tool = { type: "toolCall" as const, id: "call", name: "read", arguments: {} };
      const partial = makeAssistantMessageFixture(
        type === "toolcall_start" || type === "toolcall_end"
          ? { stopReason: "toolUse", content: [tool, { type: "text", text: "live" }] }
          : { stopReason: "stop" },
      );
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap(() => source)(responsesModel(), { messages: [] });
        now += 30;
        if (type === "toolcall_start") {
          source.push({ type, contentIndex: 0, partial, buffered: true });
        } else if (type === "toolcall_end") {
          source.push({
            type,
            contentIndex: 0,
            toolCall: tool,
            partial,
          });
        } else {
          source.push({ type, contentIndex: 0, content: "summary", partial });
        }
        now += 40;
        source.push({ type: "text_delta", contentIndex: 1, delta: "live" });
        source.end(partial);
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 30);
      expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each(["text_end", "text_delta"] as const)(
    "bounds false tool prefixes replayed on %s",
    async (type) => {
      const source = createAssistantMessageEventStream();
      const events = await collect(async () => {
        const stream = await wrap(
          wrapStreamFnPromoteStandaloneTextToolCalls(() => source, new Set(["read"])),
        )(responsesModel(), { messages: [] });
        const partial = makeAssistantMessageFixture({
          stopReason: "stop",
          content: [{ type: "text", text: "analysis is ordinary prose" }],
        });
        source.push({ type: "text_delta", contentIndex: 0, delta: "analysis", partial });
        if (type === "text_end") {
          source.push({ type, contentIndex: 0, content: "analysis is ordinary prose", partial });
        } else {
          source.push({ type, contentIndex: 0, delta: " is ordinary prose", partial });
        }
        source.push({ type: "done", reason: "stop", message: partial });
        const output = await collectStream(stream);
        expect(output.find((event) => event.type === "text_delta")).toMatchObject({
          buffered: true,
        });
        await stream.result();
      });
      expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", expect.any(Number));
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it("preserves live prefix timing through plaintext tool repair", async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const producer = createAssistantMessageEventStream();
    const events = await collect(async () => {
      const stream = await wrap(
        wrapStreamFnPromoteStandaloneTextToolCalls(() => producer, new Set(["read"])),
      )(responsesModel(), { messages: [] });
      const message = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "Answer\n[tool:re nope" }],
      });
      now += 15;
      producer.push({ type: "text_delta", contentIndex: 0, delta: "Answer\n[tool:re" });
      now += 25;
      producer.push({ type: "done", reason: "stop", message });
      now += 1000;
      await drain(stream);
      await stream.result();
    });
    expect(events[1]).toMatchObject({ timeToFirstTokenMs: 15, generationDurationMs: 25 });
  });

  it("does not time reasoning separators as output", async () => {
    const events = await collect(async () => {
      const stream = await wrap(() => {
        const source = createAssistantMessageEventStream();
        const partial = makeAssistantMessageFixture({
          stopReason: "stop",
          content: [{ type: "thinking", thinking: "\n\n" }],
        });
        source.push({ type: "thinking_delta", contentIndex: 0, delta: "\n\n", partial });
        source.end(partial);
        return source;
      })(responsesModel(), { messages: [] });
      await drain(stream);
      await stream.result();
    });
    expect(events[1]?.type).toBe("model.call.completed");
    expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
    expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
  });

  it.each(["text_delta", "toolcall_delta"] as const)(
    "reports only a bound for a synthetic first %s",
    async (type) => {
      const events = await collect(async () => {
        const response = await wrap(() => {
          const stream = createAssistantMessageEventStream();
          const partial = makeAssistantMessageFixture({ stopReason: "stop" });
          stream.push({ type, contentIndex: 0, delta: "{}", partial, buffered: true });
          stream.end(partial);
          return stream;
        })(responsesModel(), { messages: [] });
        await drain(response);
        await response.result();
      });
      expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", expect.any(Number));
      expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each([
    ["https://example.test:8443/private?token=synthetic", true, "example.test", false],
    ["https://example.test", undefined, undefined, false],
    ["http://192.168.1.2:8080", false, undefined, false],
    ["not a URL", true, undefined, false],
    ["file:///model", true, undefined, false],
    ["http://127.0.0.1", true, undefined, true],
    ["http://127.0.0.1", true, "127.0.0.1", false],
  ] as const)(
    "shares only an actual endpoint hostname privately: %s (opt-in: %s, expected: %s, native: %s)",
    async (baseUrl, captureModelServerAddress, expected, native) => {
      const model = attachModelProviderRuntimePluginHandle(
        { ...responsesModel(), baseUrl },
        {
          provider: "synthetic",
          plugin: {
            id: "synthetic",
            label: "Synthetic",
            docsPath: "/providers/synthetic",
            auth: [],
            createStreamFn: () => () => completedStream(),
            transportIgnoresBaseUrl: native,
          },
        },
      );
      const addresses: Array<string | undefined> = [];
      const unsubscribe = onTrustedInternalDiagnosticEvent((event, _metadata, privateData) => {
        if (event.type === "model.call.completed") {
          addresses.push(privateData.modelServerAddress);
        }
      });
      try {
        const events = await collect(async () => {
          const stream = await wrap(
            (_model, _context, options) => {
              const report = providerRequestObservation.get(options)?.onEndpoint;
              expect(Boolean(report)).toBe(captureModelServerAddress === true && !native);
              report?.(baseUrl);
              return completedStream();
            },
            {
              config: {
                diagnostics: { enabled: true, otel: { enabled: true, captureModelServerAddress } },
              },
            },
          )(model, { messages: [] });
          await stream.result();
        });
        expect(addresses).toEqual([expected]);
        expect(events[1]).not.toHaveProperty("modelServerAddress");
        expect(JSON.stringify(events)).not.toContain(baseUrl);
      } finally {
        unsubscribe();
      }
    },
  );

  it.each([
    { prefix: "discard", end: "success", delta: "reasoning" },
    { prefix: "keep", end: "success", delta: "reasoning" },
    { prefix: "discard", end: "failure", delta: "none" },
    { prefix: "keep", end: "success", delta: "text", tied: true },
    { prefix: "discard", end: "success", delta: "text", tied: true },
    { prefix: "none", end: "success", delta: "text", tied: true },
    { prefix: "none", end: "early", delta: "reasoning" },
    { prefix: "none", end: "early", delta: "text" },
  ])(
    "orders Responses snapshots against delivered output ($prefix prefix, $delta delta, $end)",
    async ({ prefix, end, delta, tied }) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const model = responsesModel();
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        let requestObservation: ProviderRequestObservation | undefined;
        const produce: StreamFn = (_model, _context, options) => {
          requestObservation = providerRequestObservation.get(options);
          return source;
        };
        const streamFn =
          prefix === "none"
            ? produce
            : wrapStreamFnTextTransforms({
                streamFn: produce,
                output: [{ from: prefix === "discard" ? "prefix" : "unused", to: "" }],
              });
        const stream = await wrap(streamFn)(model, { messages: [] });
        const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
        async function* wire() {
          yield {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "message", id: "answer", content: [] },
          };
          if (delta === "reasoning") {
            yield {
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "reasoning", id: "plan", summary: [] },
            };
          }
          now += 20;
          if (prefix !== "none") {
            yield { type: "response.output_text.delta", output_index: 0, delta: "prefix" };
          }
          now += tied ? 0 : 10;
          yield {
            type: "response.content_part.done",
            output_index: 0,
            part: { type: "output_text", text: "First." },
          };
          now += tied ? 0 : 30;
          if (end === "failure") {
            throw new Error("lost connection");
          }
          if (delta === "reasoning") {
            yield { type: "response.reasoning_text.delta", output_index: 1, delta: "live" };
          } else {
            yield { type: "response.output_text.delta", output_index: 0, delta: "live" };
            now += 20;
            yield { type: "response.output_text.delta", output_index: 0, delta: " suffix" };
          }
          now += tied ? 60 : 40;
          yield {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "message",
              id: "answer",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text:
                    (prefix === "none" ? "" : "prefix") +
                    "First." +
                    (delta === "text" ? "live suffix" : ""),
                  annotations: [],
                },
              ],
            },
          };
          yield {
            type: "response.completed",
            response: { id: "resp", status: "completed", output: [] },
          };
        }
        const parsing = processResponsesStream(wire(), message, source, model, {
          requestObservation,
        });
        if (end === "failure") {
          await expect(parsing).rejects.toThrow("lost connection");
          message.stopReason = "error";
          source.push({ type: "error", reason: "error", error: message });
        } else {
          await parsing;
          source.push({ type: "done", reason: "stop", message });
        }
        source.end(message);
        const seen = [];
        for await (const event of stream) {
          if ((event.type === "thinking_delta" || event.type === "text_delta") && event.delta) {
            seen.push(event.delta);
            if (end === "early") {
              break;
            }
          }
        }
        expect(seen).toEqual(
          delta === "text"
            ? [prefix === "keep" ? "prefixlive suffix" : "live suffix"]
            : [...(prefix === "keep" ? ["prefix"] : []), ...(delta === "none" ? [] : ["live"])],
        );
        if (end !== "early") {
          const result = await stream.result();
          if (end === "failure") {
            expect(result.stopReason).toBe("error");
            expect(result.content).toMatchObject([{ type: "text", text: "" }]);
          }
        }
      });
      if (end === "failure") {
        expect(events[1]).toMatchObject({ type: "model.call.error" });
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      } else if (prefix === "keep") {
        expect(events[1]).toMatchObject({ timeToFirstTokenMs: 20, generationDurationMs: 80 });
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      } else {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", tied ? 20 : 30);
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
    },
  );

  it.each(
    (["empty", "early", "live", "interleaved"] as const).flatMap((scenario) =>
      ["item", "terminal", "omitted"].map((completion) => ({ scenario, completion })),
    ),
  )(
    "settles a Responses seed against its own empty completion ($scenario, $completion)",
    async ({ scenario, completion }) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const model = responsesModel();
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        let requestObservation: ProviderRequestObservation | undefined;
        const stream = await wrap((_model, _context, options) => {
          requestObservation = requireRequestObservation(options);
          return source;
        })(model, { messages: [] });
        const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
        const item = {
          type: "message",
          id: "seed",
          role: "assistant",
          content: [{ type: "output_text", text: "seed", annotations: [] }],
        };
        async function* wire() {
          now += 20;
          yield { type: "response.output_item.added", output_index: 0, item };
          if (scenario === "early") {
            const reader = stream[Symbol.asyncIterator]();
            expect((await reader.next()).value).toMatchObject({
              type: "text_start",
              partial: { content: [{ type: "text", text: "" }] },
            });
            await reader.return?.();
          }
          now += 40;
          if (scenario === "live") {
            yield {
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "reasoning", id: "thought", summary: [] },
            };
            yield { type: "response.reasoning_text.delta", output_index: 1, delta: "live" };
          } else if (scenario === "interleaved") {
            const retained = { ...item, id: "second" };
            yield { type: "response.output_item.added", output_index: 1, item: retained };
            yield { type: "response.output_item.done", output_index: 1, item: retained };
          }
          now += 20;
          const empty = { ...item, content: [] };
          if (completion === "item") {
            yield { type: "response.output_item.done", output_index: 0, item: empty };
          }
          now += 20;
          yield {
            type: "response.completed",
            response: {
              id: "resp",
              status: "completed",
              output: completion === "terminal" ? [empty] : [],
            },
          };
        }
        await processResponsesStream(wire(), message, source, model, { requestObservation });
        source.push({ type: "done", reason: "stop", message });
        source.end(message);
        if (scenario !== "early") {
          await drain(stream);
          const result = await stream.result();
          expect(result.content[0]).toMatchObject({ type: "text", text: "" });
        }
      });
      if (scenario === "live") {
        expect(events[1]).toMatchObject({ timeToFirstTokenMs: 60, generationDurationMs: 40 });
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
      if (scenario === "interleaved") {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 60);
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      }
    },
  );

  it.each(["item", "terminal"] as const)(
    "attributes Responses snapshots to the retained message on %s completion",
    async (completion) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const model = responsesModel();
      for (const [original, final, delivered, bound, initial] of [
        ["original", "replacement", "new", 100],
        ["original", "original", "seed", 20],
        ["original", undefined, "seed", 20],
        [undefined, "original", "seed", 20],
        ["m", "m", "final", 100],
        ["m", "m", "prefix draft suffix", 20],
        ["m", "m", "answer", 20, "<think>plan</think>answer"],
        ["legacy", "legacy", "answer", 20, ["x", "answer"]],
        ["legacy", "legacy", "d", 100, ["x", "answer"]],
        ["m", "m", "retained", 20, ["removed", "retained"]],
        ["m", "m", "other", 100, ["removed", "discarded"]],
        ["m", "m", "answer", 20, ["<think>plan</think>draft", "answer"]],
        ["m", "m", "draft", 20, ["<think>plan</think>draft", "answer"]],
        ["m", "m", "new", 100, ["<think>plan</think>draft", "answer"]],
        ["m", "m", "answer", 20, ["draft<think>pl", "an</think>answer"]],
        ["m", "m", "draft", 20, ["draft<think>pl", "an</think>answer"]],
        ["m", "m", "plan", 100, ["draft<think>pl", "an</think>answer"]],
      ] as const) {
        const events = await collect(async () => {
          const source = createAssistantMessageEventStream();
          let requestObservation: ProviderRequestObservation | undefined;
          let projectSnapshotText: ReturnType<typeof providerSnapshotText.get>;
          const produce: StreamFn = (_model, _context, options) => {
            requestObservation = requireRequestObservation(options);
            projectSnapshotText =
              original === "legacy"
                ? (value) => value.replace("x", "draft")
                : providerSnapshotText.get(options);
            return source;
          };
          const invoke = initial
            ? wrapStreamFnTextTransforms({
                streamFn: produce,
                output: [{ from: "<think>plan</think>", to: "" }],
              })
            : produce;
          const stream = await wrap(invoke)(model, { messages: [] });
          const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
          const item = (id: string | undefined, value: string | readonly string[]) => ({
            type: "message",
            id,
            role: "assistant",
            content: (typeof value === "string" ? [value] : value).map((text) => ({
              type: "output_text",
              text,
              annotations: [],
            })),
          });
          async function* wire() {
            now += 20;
            yield {
              type: "response.output_item.added",
              output_index: 0,
              item: item(original, initial ?? (original === "m" ? "draft" : "seed")),
            };
            now += 80;
            if (completion === "item") {
              yield {
                type: "response.output_item.done",
                output_index: 0,
                item: item(final, delivered),
              };
            }
            yield {
              type: "response.completed",
              response: { id: "resp", status: "completed", output: [item(final, delivered)] },
            };
          }
          await processResponsesStream(wire(), message, source, model, {
            requestObservation,
            projectSnapshotText,
          });
          source.push({ type: "done", reason: "stop", message });
          source.end(message);
          await drain(stream);
          expect((await stream.result()).content[0]).toMatchObject({
            type: "text",
            text: delivered,
          });
        });
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", bound);
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
    },
  );

  it.each(["empty", "live", "retained", "early", "terminal-only", "later-summary"] as const)(
    "only times provisional Responses reasoning retained by the caller (%s)",
    async (scenario) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const model = responsesModel();
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        let requestObservation: ProviderRequestObservation | undefined;
        const stream = await wrap((_model, _context, options) => {
          requestObservation = requireRequestObservation(options);
          return source;
        })(model, { messages: [] });
        const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
        const seeded = {
          type: "reasoning",
          id: "thought",
          summary: [{ type: "summary_text", text: "draft" }],
        };
        const retainedText =
          scenario === "retained" ? "draft" : scenario === "later-summary" ? "kept" : "";
        const finished = {
          ...seeded,
          summary: retainedText ? [{ type: "summary_text", text: retainedText }] : [],
        };
        async function* wire() {
          now += 20;
          yield { type: "response.output_item.added", output_index: 0, item: seeded };
          if (scenario === "early") {
            const reader = stream[Symbol.asyncIterator]();
            expect((await reader.next()).value).toMatchObject({
              type: "thinking_start",
              partial: { content: [{ type: "thinking", thinking: "" }] },
            });
            await reader.return?.();
          }
          now += 40;
          if (scenario === "later-summary") {
            yield { type: "response.reasoning_summary_text.done", output_index: 0, text: "kept" };
          }
          if (scenario === "live") {
            yield {
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "message", id: "answer", content: [] },
            };
            yield { type: "response.output_text.delta", output_index: 1, delta: "live" };
          }
          now += 20;
          if (scenario !== "terminal-only") {
            yield { type: "response.output_item.done", output_index: 0, item: finished };
          }
          now += 20;
          yield {
            type: "response.completed",
            response: { id: "resp", status: "completed", output: [finished] },
          };
        }
        await processResponsesStream(wire(), message, source, model, { requestObservation });
        source.push({ type: "done", reason: "stop", message });
        source.end(message);
        if (scenario !== "early") {
          await drain(stream);
          const result = await stream.result();
          expect(result.content).toMatchObject([
            { type: "thinking", thinking: retainedText },
            ...(scenario === "live" ? [{ type: "text", text: "live" }] : []),
          ]);
        }
      });
      if (scenario === "live") {
        expect(events[1]).toMatchObject({ timeToFirstTokenMs: 60, generationDurationMs: 40 });
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
      if (scenario === "retained" || scenario === "later-summary") {
        expect(events[1]).toHaveProperty(
          "timeToFirstTokenUpperBoundMs",
          scenario === "later-summary" ? 60 : 20,
        );
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      }
    },
  );

  it.each(["text", "toolcall_delta", "done", "length"] as const)(
    "only accepts held argument timing after tool validation (read through %s)",
    async (through) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap(() => source)(responsesModel(), { messages: [] });
        const reader = stream[Symbol.asyncIterator]();
        now += 20;
        const snapshotAt = now;
        now += 40;
        source.push(
          { type: "text_delta", contentIndex: 0, delta: "live" },
          { snapshotAt, provisional: true },
        );
        expect(await reader.next()).toMatchObject({ value: { type: "text_delta", delta: "live" } });
        if (through === "text") {
          await reader.return?.();
          return;
        }
        now += 40;
        const reason = through === "length" ? "length" : "toolUse";
        const message = makeAssistantMessageFixture({
          stopReason: reason,
          content: [
            { type: "text", text: "live" },
            ...(reason === "toolUse"
              ? [
                  {
                    type: "toolCall" as const,
                    id: "call",
                    name: "read",
                    arguments: { path: "here" },
                  },
                ]
              : []),
          ],
        });
        if (reason === "toolUse") {
          source.push(
            {
              type: "toolcall_delta",
              contentIndex: 1,
              delta: '{"path":"here"}',
              buffered: true,
              partial: message,
            },
            { snapshotAt },
          );
          await reader.next();
          if (through === "toolcall_delta") {
            await reader.return?.();
            return;
          }
        }
        source.push({ type: "done", reason, message });
        source.end(message);
        await drain(stream);
        await stream.result();
      });
      if (through === "text" || through === "length") {
        expect(events[1]).toHaveProperty("timeToFirstTokenMs", 60);
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      } else {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 20);
        expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      }
      if (through !== "length") {
        expect(events[1]).not.toHaveProperty("generationDurationMs");
      }
    },
  );

  it("keeps first output but not generation when the reader closes before completion", async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const events = await collect(async () => {
      const source = createAssistantMessageEventStream();
      const stream = await wrap(() => source)(responsesModel(), { messages: [] });
      const reader = stream[Symbol.asyncIterator]();
      now += 60;
      source.push({ type: "text_delta", contentIndex: 0, delta: "a" });
      await reader.next();
      now += 30;
      source.push({ type: "text_delta", contentIndex: 0, delta: "b" });
      await reader.next();
      await reader.return?.();
    });
    expect(events[1]).toMatchObject({ timeToFirstTokenMs: 60, durationMs: 90 });
    expect(events[1]).not.toHaveProperty("generationDurationMs");
  });

  it.each([true, false])(
    "bounds a snapshot-only failure only for observed output (populated=%s)",
    async (populated) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap((_model, _context, options) => {
          now += 30;
          requireRequestObservation(options).snapshot = {
            kind: populated ? "initial" : "buffered",
            timestamp: now,
          };
          return source;
        })(responsesModel(), { messages: [] });
        const error = makeAssistantMessageFixture({ stopReason: "error", content: [] });
        now += 60;
        source.push({ type: "error", reason: "error", error });
        source.end(error);
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toMatchObject({ type: "model.call.error", durationMs: 90 });
      if (populated) {
        expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 30);
      } else {
        expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
      }
      expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each(["error", "aborted"] as const)(
    "retains total and first output but omits generation after a stalled read (%s)",
    async (reason) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap(() => source)(responsesModel(), { messages: [] });
        now += 60;
        source.push({ type: "text_delta", contentIndex: 0, delta: "a" });
        now += 30;
        source.push({ type: "text_delta", contentIndex: 0, delta: "b" });
        now += 29_910;
        const error = makeAssistantMessageFixture({ stopReason: reason });
        source.push({ type: "error", reason, error });
        source.end(error);
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toMatchObject({
        type: "model.call.error",
        durationMs: 30_000,
        timeToFirstTokenMs: 60,
      });
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it("bounds retry observations and retains them on failure without inventing output timing", async () => {
    const events = await collect(async () => {
      const stream = await wrap(async (model, _context, options) => {
        for (let count = 0; count < 20; count++) {
          await options?.onResponse?.({ status: 503, headers: {} }, model);
        }
        const source = createAssistantMessageEventStream();
        const error = makeAssistantMessageFixture();
        source.push({ type: "error", reason: "error", error });
        source.end(error);
        return source;
      })(responsesModel(), { messages: [] });
      await drain(stream);
      await stream.result();
    });
    expect(events[1]).toMatchObject({
      type: "model.call.error",
      retryEvents: expect.arrayContaining([
        { kind: "retry", status: 503, timestamp: expect.any(Number) },
      ]),
    });
    expect(events.find((event) => event.type === "model.call.error")?.retryEvents).toHaveLength(16);
    expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
    expect(events[1]).not.toHaveProperty("generationDurationMs");
  });

  it("uses decoded live output even if a streaming server sends a JSON header", async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const events = await collect(async () => {
      const stream = await wrap(async (model, _context, options) => {
        await options?.onResponse?.(
          { status: 200, headers: { "content-type": "application/json" } },
          model,
        );
        const source = createAssistantMessageEventStream();
        now += 40;
        source.push({ type: "text_delta", contentIndex: 0, delta: "a" });
        now += 30;
        source.push({ type: "text_delta", contentIndex: 0, delta: "b" });
        source.end(makeAssistantMessageFixture({ stopReason: "stop" }));
        return source;
      })(responsesModel(), { messages: [] });
      await drain(stream);
      await stream.result();
    });
    expect(events[1]).toMatchObject({ timeToFirstTokenMs: 40, generationDurationMs: 30 });
    expect(events[1]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
  });

  it.each(["initial", "subsequent"] as const)(
    "uses the first snapshot time when a later suffix is delivered as a delta (%s without ordinal)",
    async (kind) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const events = await collect(async () => {
        const producer = createAssistantMessageEventStream();
        const stream = await wrap((_model, _context, options) => {
          now += 30;
          requireRequestObservation(options).snapshot =
            kind === "initial"
              ? { kind, timestamp: now }
              : { kind, timestamp: now, projected: true };
          return producer;
        })(responsesModel(), { messages: [] });
        const message = makeAssistantMessageFixture({
          stopReason: "stop",
          content: [{ type: "text", text: "First. More." }],
        });
        now += 30;
        producer.push({ type: "text_delta", contentIndex: 0, delta: " More." });
        producer.push({ type: "done", reason: "stop", message });
        await drain(stream);
        expect((await stream.result()).content).toEqual(message.content);
      });
      expect(events[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", 30);
      expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each([
    "application/json; charset=utf-8",
    "text/event-stream",
    "application/vnd.api+json",
    undefined,
  ])(
    "does not treat buffered output converted into deltas as a token stream (%s)",
    async (contentType) => {
      let now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const events = await collect(async () => {
        const observed = await wrap(async (model, _context, options) => {
          await options?.onResponse?.(
            { status: 200, headers: contentType ? { "content-type": contentType } : {} },
            model,
          );
          const stream = createAssistantMessageEventStream();
          now += 80;
          requireRequestObservation(options).snapshot = { kind: "buffered", timestamp: now };
          stream.push({ type: "text_delta", contentIndex: 0, delta: "answer" });
          stream.end(
            makeAssistantMessageFixture({
              stopReason: "stop",
              content: [{ type: "text", text: "answer" }],
            }),
          );
          return stream;
        })(responsesModel(), { messages: [] });
        await drain(observed);
        await observed.result();
      });
      expect(events[1]).toMatchObject({ timeToFirstTokenUpperBoundMs: 80 });
      expect(events[1]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[1]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each([
    [20, 20, 110],
    [0, 0, 130],
    [200, 200, 0],
    [-1, undefined, undefined],
    ["20", undefined, undefined],
    [Number.NaN, undefined, undefined],
    [undefined, undefined, undefined],
  ] as const)(
    "separates reported processing %s from delayed terminal settlement",
    async (processingMs, expectedProcessingMs, expectedWaitMs) => {
      let now = Date.parse("2026-07-09T18:30:00.000Z");
      const startedAt = now;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const assistant = {
        role: "assistant",
        stopReason: "stop",
        content: "private-answer",
        diagnostics: [{ type: "provider_timing", timestamp: now, details: { processingMs } }],
      };
      async function* stream() {
        now += 10;
        yield { type: "start", partial: { private: "private-payload" } };
        now += 20;
        yield { type: "done", message: assistant };
      }
      const source = Object.assign(stream(), {
        result: async () => {
          now += 100;
          return assistant;
        },
      });
      const wrapped = wrap((() => source) as unknown as StreamFn, {
        config: { diagnostics: { flags: ["timeline"] } },
      });
      const { ended } = hooks();
      let events: Record<string, unknown>[] = [];
      const diagnostics = await collect(async () => {
        events = await timeline(async () => {
          const response = await wrapped(
            {} as never,
            { messages: [{ role: "user", content: "private-prompt" }] } as never,
          );
          await drain(response);
          await response.result();
          await response.result();
        }, null);
      });
      expect(events).toMatchObject([
        { name: "provider.request.started", timestamp: new Date(startedAt).toISOString() },
        { name: "provider.request.activity", timestamp: new Date(startedAt + 10).toISOString() },
        {
          type: "provider.request",
          durationMs: 130,
          ok: true,
          attributes: {
            terminalAtMs: startedAt + 130,
            lastProviderActivityAtMs: startedAt + 30,
            terminalReason: "stop",
          },
        },
      ]);
      for (const record of [diagnostics.at(-1), events.at(-1)?.attributes]) {
        if (expectedProcessingMs === undefined) {
          expect(record).not.toHaveProperty("providerProcessingMs");
          expect(record).not.toHaveProperty("providerWaitEstimateMs");
        } else {
          expect(record).toMatchObject({
            providerProcessingMs: expectedProcessingMs,
            providerWaitEstimateMs: expectedWaitMs,
          });
        }
      }
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ended.mock.calls[0]?.[0]).not.toHaveProperty("providerProcessingMs");
      expect(ended.mock.calls[0]?.[0]).not.toHaveProperty("providerWaitEstimateMs");
      expect(JSON.stringify(events)).not.toMatch(/private-(?:answer|payload|prompt)/);
    },
  );

  it("reports only the kind of new output, not keepalives or cumulative snapshots", async () => {
    const source = createAssistantMessageEventStream();
    const partial = makeAssistantMessageFixture({
      content: [{ type: "text", text: "already seen" }],
    });
    source.push({ type: "start", partial });
    for (const type of ["thinking_delta", "text_delta", "toolcall_delta"] as const) {
      source.push({ type, delta: "", contentIndex: 0, partial });
      source.push({ type, delta: "private delta", contentIndex: 0, partial });
    }
    source.end(partial);
    const onOutputDelta = vi.fn();
    const stream = await wrap(() => source, { onOutputDelta })(responsesModel(), { messages: [] });
    await drain(stream);
    expect(onOutputDelta.mock.calls).toEqual([
      ["thinking_delta"],
      ["text_delta"],
      ["toolcall_delta"],
    ]);
  });

  it("does not assimilate concrete event values as promises", async () => {
    let assimilations = 0;
    const chunk = new Proxy<AssistantMessageEvent>(
      { type: "text_delta", contentIndex: 0, delta: "x" },
      {
        get(target, property, receiver) {
          if (property === "then") {
            assimilations++;
          }
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const ready = Promise.resolve({ done: false as const, value: chunk });
    const response = await wrap(() => ({
      [Symbol.asyncIterator]: () => ({ next: () => ready }),
      result: async () => makeAssistantMessageFixture(),
    }))(responsesModel(), { messages: [] });
    const iterator = response[Symbol.asyncIterator]();
    try {
      for (let index = 0; index < 3; index++) {
        const next = await iterator.next();
        expect(assimilations).toBe(0);
        expect(next.value).toBe(chunk);
        expect(next.done).toBe(false);
      }
    } finally {
      await iterator.return?.();
    }
  });

  it.each(["return", "throw", "rejected return"] as const)(
    "serializes overlapping reads before consumer %s and closes subsequent reads",
    async (operation) => {
      const first = createDeferredCore<IteratorResult<AssistantMessageEvent>>();
      const chunks: AssistantMessageEvent[] = ["first", "second"].map((delta) => ({
        type: "text_delta",
        contentIndex: 0,
        delta,
      }));
      const next = vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValue({ done: false, value: chunks[1] });
      const close = vi.fn().mockResolvedValue({ done: true, value: undefined });
      const failure = new Error("consumer stopped");
      const events = await collect(async () => {
        const response = await wrap(() => ({
          [Symbol.asyncIterator]: () => ({ next, return: close }),
          result: async () => makeAssistantMessageFixture(),
        }))(responsesModel(), { messages: [] });
        const iterator = response[Symbol.asyncIterator]();
        const reads = [iterator.next(), iterator.next()];
        const closing =
          operation === "throw"
            ? iterator.throw!(failure)
            : iterator.return!(
                operation === "rejected return" ? Promise.reject(failure) : "closed",
              );
        const closed =
          operation === "return"
            ? expect(closing).resolves.toEqual({ done: true, value: "closed" })
            : expect(closing).rejects.toBe(failure);
        expect(next).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
        first.resolve({ done: false, value: chunks[0]! });
        expect(await Promise.all(reads)).toEqual(chunks.map((value) => ({ done: false, value })));
        await closed;
        if (operation !== "rejected return") {
          expect(await iterator.next()).toEqual({ done: true, value: undefined });
        } else {
          await expect(iterator.next()).rejects.toBe(failure);
        }
        expect(next).toHaveBeenCalledTimes(2);
        expect(close).toHaveBeenCalledTimes(operation === "return" ? 1 : 0);
      });
      expect(events.map((event) => event.type)).toEqual([
        "model.call.started",
        operation === "return" ? "model.call.completed" : "model.call.error",
      ]);
    },
  );

  it("marks serialized request bytes before transport consumption without logging content", async () => {
    const wrapped = wrap(async (_model, _context, options) => {
      const request = await prepareModelRequestBody(options)({
        stream: true,
        input: [{ role: "user", content: "private preparation fixture" }],
      });
      expect(await new Response(request.body).text()).toContain("private preparation fixture");
      return completedStream();
    });
    const events = await timeline(async () => {
      const response = await wrapped(
        makeProviderModelFixture({
          id: "test-model",
          provider: "openai",
          api: "openai-responses",
          baseUrl: "https://synthetic.invalid",
        }),
        { messages: [] },
      );
      await drain(response);
      await response.result();
    });
    expect(events.map((event) => event.name)).toEqual([
      "provider.request.started",
      "provider.request.serialized",
      "provider.request",
    ]);
    expect(events[1]).toMatchObject({ type: "mark", runId: "run-1", spanId: "call-1" });
    expect(JSON.stringify(events)).not.toContain("private preparation fixture");
  });

  it.each(
    ["lazy", "pre-bound", "lazy pre-bound", "mixed"].flatMap((mode) =>
      (["raw", "stream", "streamSimple"] as const).map((route) => ({ mode, route })),
    ),
  )("preserves stream interest through $mode delivery via $route", async ({ mode, route }) => {
    setDiagnosticsEnabledForProcess(false);
    const text = "x".repeat(1000);
    const expected = mode === "mixed" ? "held" + text : text;
    const reply = makeAssistantMessageFixture({
      stopReason: "stop",
      content: [{ type: "text", text: expected }],
    });
    const source = createAssistantMessageEventStream();
    const prebound = mode.endsWith("pre-bound");
    const deferred = mode.startsWith("lazy");
    const produce = (target: typeof source) => {
      if (mode === "mixed") {
        target.push({ type: "text_delta", contentIndex: 0, delta: "held", buffered: true });
      }
      target.push({ type: "text_delta", contentIndex: 0, delta: "x" });
      const clock = vi.spyOn(Date, "now");
      try {
        for (let i = 1; i < text.length; i++) {
          target.push({ type: "text_delta", contentIndex: 0, delta: "x" });
        }
        expect(clock).toHaveBeenCalledTimes(prebound ? 999 : 0);
      } finally {
        clock.mockRestore();
      }
      target.push({ type: "done", reason: "stop", message: reply });
    };
    const lazy = {
      push: source.push.bind(source),
      end: source.end.bind(source),
      result: async () => reply,
      async *[Symbol.asyncIterator]() {
        const inner = createAssistantMessageEventStream();
        produce(inner);
        yield* inner;
      },
    };
    const producer = deferred ? lazy : source;
    if (prebound) {
      setStreamTimingInterest(producer, true);
    }
    const model = responsesModel();
    const runtime = createNodeLlmRuntime();
    const provide = () => producer;
    runtime.registry.registerApiProvider({
      api: model.api,
      stream: provide,
      streamSimple: provide,
    });
    const stream = await wrap(
      route === "raw" ? provide : () => runtime[route](model, { messages: [] }),
    )(model, { messages: [] });
    if (!deferred) {
      produce(source);
    }
    const events = await collectStream(stream);
    expect(events[0]).toMatchObject({ type: "text_delta", delta: expected });
    if (prebound && events[0]) {
      expect(getAssistantEventTimes(events[0])?.first).toBeTypeOf("number");
    }
    expect(await stream.result()).toBe(reply);
  });

  it("enters only the transport context for 1000 unobserved live reads", async () => {
    setDiagnosticsEnabledForProcess(false);
    const source = createAssistantMessageEventStream();
    const reply = makeAssistantMessageFixture({
      stopReason: "stop",
      content: [{ type: "text", text: "x".repeat(1000) }],
    });
    const stream = await wrap(() => source)(responsesModel(), { messages: [] });
    const iterator = stream[Symbol.asyncIterator]();
    const scopes = vi.spyOn(AsyncLocalStorage.prototype, "run");
    let delivered = "";
    let count;
    try {
      for (let i = 0; i < 1000; i++) {
        const pending = iterator.next();
        source.push({ type: "text_delta", contentIndex: 0, delta: "x" });
        const next = await pending;
        if (next.done || next.value.type !== "text_delta") {
          throw new Error("missing live text");
        }
        delivered += next.value.delta;
      }
      count = scopes.mock.calls.filter(([store]) => typeof store === "boolean").length;
    } finally {
      scopes.mockRestore();
    }
    source.push({ type: "done", reason: "stop", message: reply });
    await iterator.next();
    expect(delivered).toBe("x".repeat(1000));
    expect(await stream.result()).toBe(reply);
    expect(count).toBe(0);
  });

  it.each(["disabled", "hook", "metrics", "traced"])(
    "queues 1000 deltas with producer work only for a timing consumer: %s",
    async (mode) => {
      resetDiagnosticEventsForTest();
      const traced = mode === "traced";
      setDiagnosticsEnabledForProcess(mode !== "disabled");
      const hook = mode === "hook" ? hooks() : undefined;
      if (traced || mode === "metrics") {
        onInternalDiagnosticEvent(() => {}, {
          include: ["model.call.completed"],
          includeOutputTiming: traced,
        });
      }
      const text = "x".repeat(1000);
      const reply = makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text }],
      });
      const model = makeProviderModelFixture({
        provider: "synthetic",
        api: "openai-completions",
        id: "test",
        baseUrl: "https://example.test/v1",
      });
      const produce = vi.fn(() => createAssistantMessageEventStream());
      const stream = await wrap(produce)(model, { messages: [] });
      const source = produce.mock.results[0]?.value;
      if (!source) {
        throw new Error("missing producer");
      }
      const clock = vi.spyOn(Date, "now");
      const writes = vi.spyOn(WeakMap.prototype, "set");
      let counts;
      try {
        for (let i = 0; i < text.length; i++) {
          clock.mockReturnValue(1000 + i);
          source.push({ type: "text_delta", contentIndex: 0, delta: "x" });
        }
        counts = {
          clocks: clock.mock.calls.length,
          writes: writes.mock.calls.filter(
            ([event]) =>
              typeof event === "object" && "type" in event && event.type === "text_delta",
          ).length,
        };
      } finally {
        writes.mockRestore();
        clock.mockRestore();
      }
      source.push({ type: "done", reason: "stop", message: reply });
      const events = await collectStream(stream);
      expect(events).toEqual([
        { type: "text_delta", contentIndex: 0, delta: text },
        { type: "done", reason: "stop", message: reply },
      ]);
      expect(await stream.result()).toBe(reply);
      const first = events[0];
      if (!first) {
        throw new Error("missing combined text");
      }
      if (hook) {
        await waitForDiagnosticEventsDrained();
        expect(hook.ended.mock.calls[0]?.[0]).toMatchObject({
          responseStreamBytes: 1000 + Buffer.byteLength(JSON.stringify(events[1])),
          timeToFirstByteMs: expect.any(Number),
        });
      }
      expect(counts).toEqual(traced ? { clocks: 1000, writes: 1999 } : { clocks: 0, writes: 0 });
      if (traced) {
        expect(getAssistantEventTimes(first)).toMatchObject({ first: 1000, last: 1999 });
      } else {
        expect(getAssistantEventTimes(first)).toBeUndefined();
      }
    },
  );

  it.each(
    ["disabled", "unobserved", "unrelated"].flatMap((mode) =>
      [false, true].map((explicit) => ({ mode, explicit })),
    ),
  )(
    "skips unconsumed prompt and byte statistics when diagnostics are $mode (explicit: $explicit)",
    async ({ mode, explicit }) => {
      resetDiagnosticEventsForTest();
      setDiagnosticsEnabledForProcess(mode !== "disabled");
      if (mode === "unrelated") {
        onInternalDiagnosticEvent(() => {}, { include: ["model.usage"] });
      }
      let promptInspected = false;
      const streamContext = {
        systemPrompt: "system",
        get messages() {
          promptInspected = true;
          return [{ role: "user", content: "x", timestamp: 1 }];
        },
        get tools() {
          promptInspected = true;
          return [{ name: "lookup", description: "d", parameters: { type: "object" } }];
        },
      };
      const requestSerialized = vi.fn(() => ({ request: "synthetic" }));
      const chunkSerialized = vi.fn(() => ({ response: "synthetic" }));
      const resultSerialized = vi.fn(() => ({ result: "synthetic" }));
      const argumentRead = vi.fn(() => "ready");
      const preview = makeAssistantMessageFixture({
        content: [
          {
            type: "toolCall",
            name: "read",
            id: "call",
            arguments: {
              get q() {
                return argumentRead();
              },
            },
          },
        ],
      });
      const previewRead = vi.fn(() => preview.content);
      const partial = {
        ...preview,
        get content() {
          return previewRead();
        },
      };
      const assistant = Object.assign(
        makeAssistantMessageFixture({ stopReason: "stop", errorMessage: undefined }),
        { toJSON: resultSerialized },
      );
      const onTerminal = vi.fn();
      const onSucceeded = vi.fn();
      const wrapped = wrap(
        async (model, _context, options) => {
          await options?.onPayload?.({ toJSON: requestSerialized }, model);
          const stream = createAssistantMessageEventStream();
          const start = { type: "start" as const, partial: assistant, toJSON: chunkSerialized };
          stream.push(start);
          stream.push({
            type: "toolcall_start",
            contentIndex: 0,
            buffered: true,
            partial,
          });
          for (const delta of ['{"q":', '"ready"', "}"]) {
            stream.push(
              {
                type: "toolcall_delta",
                contentIndex: 0,
                delta,
                partial,
              },
              explicit ? { toolAcceptance: { confirmed: true } } : undefined,
            );
          }
          stream.push({ type: "done", reason: "stop", message: assistant });
          stream.end(assistant);
          return stream;
        },
        { onTerminal, onSucceeded },
      );

      const stream = await wrapped({} as never, streamContext as never, {});
      await drain(stream);
      expect(await stream.result()).toBe(assistant);

      expect(promptInspected).toBe(false);
      expect({
        partialReads: previewRead.mock.calls.length,
        argumentReads: argumentRead.mock.calls.length,
      }).toEqual({ partialReads: 0, argumentReads: 0 });
      expect(requestSerialized).not.toHaveBeenCalled();
      expect(chunkSerialized).not.toHaveBeenCalled();
      expect(resultSerialized).not.toHaveBeenCalled();
      expect(onTerminal).toHaveBeenCalledOnce();
      expect(onSucceeded).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "excludes tool-start timing metadata from response bytes (buffered=%s)",
    async (buffered) => {
      const partial = makeAssistantMessageFixture({ stopReason: "stop" });
      const start = { type: "toolcall_start", contentIndex: 0 } as const;
      const events = await collect(async () => {
        const source = createAssistantMessageEventStream();
        const stream = await wrap(() => source)(responsesModel(), { messages: [] });
        source.push({ ...start, partial, ...(buffered ? { buffered: true as const } : {}) });
        source.end(partial);
        await drain(stream);
        await stream.result();
      });
      expect(events[1]).toMatchObject({
        responseStreamBytes: Buffer.byteLength(JSON.stringify(start), "utf8"),
      });
    },
  );

  it.each(["stop", "error"] as const)(
    "preserves exact byte and usage statistics for a metrics-only %s listener",
    async (stopReason) => {
      const baseUsage = { input: 11, output: 7, cacheRead: 3, cacheWrite: 2, reasoningTokens: 5 };
      resetDiagnosticEventsForTest();
      const events: DiagnosticEventPayload[] = [];
      const type = stopReason === "stop" ? "model.call.completed" : "model.call.error";
      const stop = onTrustedInternalDiagnosticEvent((event) => events.push(event), {
        includeTrusted: [type],
        includePromptStats: false,
        includeOutputTiming: false,
      });
      const assistant = makeAssistantMessageFixture({
        content: [{ type: "text", text: "reply" }],
        stopReason,
      });
      assistant.usage = { ...assistant.usage, ...baseUsage, totalTokens: 28 };
      const terminal: AssistantMessageEvent =
        stopReason === "stop"
          ? { type: "done", reason: "stop", message: assistant }
          : { type: "error", reason: "error", error: assistant };
      const delta = "é🦞";
      const payload = { request: "synthetic" };
      const wrapped = wrapTextOutput(payload, delta, assistant, terminal);
      try {
        const stream = await wrapped({} as never, { messages: [] });
        await drain(stream);
        await stream.result();
        await waitForDiagnosticEventsDrained();
      } finally {
        stop();
      }

      expect(events).toEqual([
        expect.objectContaining({
          type,
          requestPayloadBytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
          responseStreamBytes:
            Buffer.byteLength(delta, "utf8") + Buffer.byteLength(JSON.stringify(terminal), "utf8"),
          usage: { ...baseUsage, total: 28, promptTokens: 16, cost: { total: 0 } },
        }),
      ]);
      expect(events[0]).not.toHaveProperty("promptStats");
      expect(events[0]).not.toHaveProperty("timeToFirstTokenMs");
      expect(events[0]).not.toHaveProperty("generationDurationMs");
    },
  );

  it.each(
    [false, true].flatMap((enabled) => [false, true].map((explicit) => ({ enabled, explicit }))),
  )(
    "counts hook bytes without reading tool previews (diagnostics enabled: $enabled, explicit: $explicit)",
    async ({ enabled, explicit }) => {
      resetDiagnosticEventsForTest();
      setDiagnosticsEnabledForProcess(enabled);
      const { ended } = hooks();
      const read = vi.fn(() => "ready");
      const partial = makeAssistantMessageFixture({
        content: [
          {
            type: "toolCall",
            id: "call",
            name: "read",
            arguments: {
              get q() {
                return read();
              },
            },
          },
        ],
      });
      const inspect = vi.fn(() => partial.content);
      const preview = {
        ...partial,
        get content() {
          return inspect();
        },
      };
      const result = makeAssistantMessageFixture({ stopReason: "stop", content: [] });
      const terminal = { type: "done" as const, reason: "stop" as const, message: result };
      const opening = { type: "toolcall_start" as const, contentIndex: 0 };
      const payload = { request: "test" };
      const delta = '{"q":"ready"}';
      const stream = await wrap(async (model, _context, options) => {
        await options?.onPayload?.(payload, model);
        const source = createAssistantMessageEventStream();
        source.push({ ...opening, partial: preview, buffered: true });
        source.push(
          { type: "toolcall_delta", contentIndex: 0, delta, partial: preview },
          explicit ? { toolAcceptance: { confirmed: true } } : undefined,
        );
        source.push(terminal);
        source.end(result);
        return source;
      })(responsesModel(), { messages: [] });
      await drain(stream);
      expect(await stream.result()).toBe(result);
      await waitForDiagnosticEventsDrained();
      expect(ended).toHaveBeenCalledOnce();
      expect(ended.mock.calls[0]?.[0]).toMatchObject({
        requestPayloadBytes: Buffer.byteLength(JSON.stringify(payload)),
        responseStreamBytes:
          Buffer.byteLength(JSON.stringify(opening)) +
          Buffer.byteLength(delta) +
          Buffer.byteLength(JSON.stringify(terminal)),
        timeToFirstByteMs: expect.any(Number),
      });
      expect({
        previewReads: inspect.mock.calls.length,
        argumentReads: read.mock.calls.length,
      }).toEqual({ previewReads: 0, argumentReads: 0 });
    },
  );

  it.each(
    [false, true].flatMap((enabled) =>
      [false, true].flatMap((withEnd) =>
        (["stop", "length"] as const).map((reason) => ({ enabled, withEnd, reason })),
      ),
    ),
  )(
    "avoids timing-only reads during byte accounting: enabled=$enabled withEnd=$withEnd $reason",
    async ({ enabled, withEnd, reason }) => {
      resetDiagnosticEventsForTest();
      setDiagnosticsEnabledForProcess(enabled);
      const { ended } = hooks();
      const onOutputDelta = vi.fn();
      const onReplyUsage = vi.fn();
      const raw = createAssistantMessageEventStream();
      for (const delta of ["a", "b"]) {
        raw.push({ type: "text_delta", contentIndex: 0, delta }, { trackTextAppends: true });
      }
      const text = await raw[Symbol.asyncIterator]().next();
      if (text.done || text.value.type !== "text_delta") {
        throw new Error("missing queued delta");
      }
      const tail = getAssistantEventTimes(text.value)?.textAppends;
      if (!tail?.previous) {
        throw new Error("missing tracked text");
      }
      const previous = tail.previous;
      const reads = vi.fn(() => previous);
      Object.defineProperty(tail, "previous", { configurable: true, get: reads });
      const readReasoning = vi.fn(() => "c");
      const reply = makeAssistantMessageFixture({
        stopReason: reason,
        content: [
          {
            type: "thinking",
            get thinking() {
              return readReasoning();
            },
          },
        ],
      });
      const inspect = vi.fn(() => reply.content);
      const partial = {
        ...reply,
        get content() {
          return inspect();
        },
      };
      const terminal = { type: "done" as const, reason, message: reply };
      const source = createAssistantMessageEventStream();
      source.push(text.value);
      source.push({ type: "thinking_delta", contentIndex: 0, delta: "c", partial });
      const end = { type: "thinking_end" as const, contentIndex: 0, content: "c" };
      if (withEnd) {
        source.push({ ...end, partial });
      }
      source.push(terminal);
      source.end(reply);
      const terminalScans = vi.spyOn(reply.content, "some");
      const retainedScans = vi.spyOn(reply.content, "entries");
      reads.mockClear();
      inspect.mockClear();
      const stream = await wrap(() => source, { onOutputDelta, onReplyUsage })(responsesModel(), {
        messages: [],
      });
      const deltas = [];
      for await (const event of stream) {
        if (event.type === "text_delta" || event.type === "thinking_delta") {
          deltas.push(event.delta);
        }
      }
      expect(deltas).toEqual(["ab", "c"]);
      const scansBeforeResult = terminalScans.mock.calls.length;
      terminalScans.mockRestore();
      readReasoning.mockClear();
      expect(await stream.result()).toBe(reply);
      expect(readReasoning).not.toHaveBeenCalled();
      await waitForDiagnosticEventsDrained();
      expect(ended).toHaveBeenCalledOnce();
      expect(ended.mock.calls[0]?.[0]).toMatchObject({
        responseStreamBytes:
          3 +
          Buffer.byteLength(JSON.stringify(terminal)) +
          (withEnd ? Buffer.byteLength(JSON.stringify(end)) : 0),
      });
      expect(onOutputDelta.mock.calls).toEqual([["text_delta"], ["thinking_delta"]]);
      expect(onReplyUsage.mock.calls).toEqual([[reply.usage]]);
      expect(retainedScans).not.toHaveBeenCalled();
      expect({
        scansBeforeResult,
        appendWalks: reads.mock.calls.length,
        redactionReads: inspect.mock.calls.length,
      }).toEqual({ scansBeforeResult: 0, appendWalks: 0, redactionReads: 0 });
    },
  );

  it.each(["standalone", "endpoint", "timing"])(
    "Responses reasoning timing interest: %s",
    async (mode) => {
      const seed = vi.fn(() => "initial");
      const observation: ProviderRequestObservation | undefined =
        mode === "standalone"
          ? undefined
          : { observeOutputTiming: mode === "timing", onEndpoint: vi.fn() };
      const final = {
        id: "r",
        type: "reasoning",
        summary: [{ type: "summary_text", text: "initial" }],
      };
      async function* wire() {
        yield {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            ...final,
            summary: [
              {
                type: "summary_text",
                get text() {
                  return seed();
                },
              },
            ],
          },
        };
        yield { type: "response.output_item.done", output_index: 0, item: final };
        yield {
          type: "response.completed",
          response: { id: "resp", status: "completed", output: [final] },
        };
      }
      const source = createAssistantMessageEventStream();
      const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
      await processResponsesStream(wire(), message, source, responsesModel(), {
        requestObservation: observation,
      });
      source.end(message);
      expect(message.content).toMatchObject([{ type: "thinking", thinking: "initial" }]);
      expect({
        inspected: seed.mock.calls.length > 0,
        observed: observation?.snapshot !== undefined,
      }).toEqual({ inspected: mode === "timing", observed: mode === "timing" });
    },
  );

  it.each(["standalone", "endpoint", "timing"])(
    "Responses argument timing interest: %s",
    async (mode) => {
      const requestObservation: ProviderRequestObservation | undefined =
        mode === "standalone"
          ? undefined
          : { observeOutputTiming: mode === "timing", onEndpoint: vi.fn() };
      const whitespace = " \t  ";
      const tool = {
        id: "fc",
        call_id: "c",
        type: "function_call",
        name: "read",
        arguments: "{}",
        status: "completed",
      };
      let scans = 0;
      async function* wire() {
        yield {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...tool, arguments: "", status: "in_progress" },
        };
        const event = {
          type: "response.function_call_arguments.delta",
          item_id: "fc",
          output_index: 0,
        };
        yield { ...event, delta: "{" };
        const trim = vi.spyOn(String.prototype, "trim");
        try {
          yield { ...event, delta: whitespace };
          scans = trim.mock.contexts.filter((value) => String(value) === whitespace).length;
        } finally {
          trim.mockRestore();
        }
        yield { ...event, delta: "}" };
        yield { type: "response.output_item.done", output_index: 0, item: tool };
        yield {
          type: "response.completed",
          response: { id: "resp", status: "completed", output: [tool] },
        };
      }
      const source = createAssistantMessageEventStream();
      const message = makeAssistantMessageFixture({ content: [], stopReason: "toolUse" });
      await processResponsesStream(wire(), message, source, responsesModel(), {
        requestObservation,
      });
      source.end(message);
      const args = [];
      for await (const event of source) {
        if (event.type === "toolcall_delta") {
          args.push(event.delta);
        }
      }
      expect(args.join("")).toBe("{" + whitespace + "}");
      expect(message.content).toMatchObject([{ type: "toolCall", name: "read", arguments: {} }]);
      expect(scans).toBe(mode === "timing" ? 1 : 0);
    },
  );

  it("leaves standalone SDK streams unobserved before, during and after request settlement", async () => {
    const reads = vi.fn(() => [
      { type: "toolCall" as const, id: "call", name: "read", arguments: {} },
    ]);
    const partial = {
      ...makeAssistantMessageFixture(),
      get content() {
        return reads();
      },
    };
    const standalone = async () => {
      const source = createAssistantMessageEventStream();
      source.push(
        { type: "toolcall_delta", contentIndex: 0, partial, delta: "{}" },
        { toolAcceptance: { confirmed: true } },
      );
      source.end(makeAssistantMessageFixture({ stopReason: "stop", content: [] }));
      await drain(source);
    };
    await collect(async () => {
      await standalone();
      expect.soft(reads).not.toHaveBeenCalled();
      reads.mockClear();
      const gate = Promise.withResolvers<void>();
      const pending = wrap(async () => {
        await gate.promise;
        return completedStream();
      })(responsesModel(), { messages: [] });
      await standalone();
      expect.soft(reads).not.toHaveBeenCalled();
      reads.mockClear();
      gate.resolve();
      const stream = await pending;
      await drain(stream);
      await stream.result();
      await standalone();
      expect(reads).not.toHaveBeenCalled();
    });
  });

  it.each(["hook", "trace"] as const)(
    "preserves byte statistics for a %s consumer without diagnostic listeners",
    async (consumer) => {
      resetDiagnosticEventsForTest();
      const { ended } = consumer === "hook" ? hooks() : { ended: undefined };
      const traceEvents: DiagnosticEventPayload[] = [];
      const stopTrace =
        consumer === "trace"
          ? registerDiagnosticTracePropagationBridge({
              resolveTraceContext: (trace) => trace,
              prepareEvent(event: DiagnosticEventPayload) {
                if (event.type === "model.call.completed") {
                  traceEvents.push(event);
                }
              },
            })
          : undefined;
      setDiagnosticsEnabledForProcess(consumer === "trace");
      const payload = { request: "é" };
      const delta = "🦞";
      const assistant = makeAssistantMessageFixture({
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: delta }],
      });
      const terminal = { type: "done" as const, reason: "stop" as const, message: assistant };
      const wrapped = wrapTextOutput(payload, delta, assistant, terminal);
      try {
        const stream = await wrapped({} as never, { messages: [] });
        await drain(stream);
        await stream.result();
        await waitForDiagnosticEventsDrained();
      } finally {
        stopTrace?.();
      }

      const observed = ended ? ended.mock.calls.map(([event]) => event) : traceEvents;
      expect(observed).toEqual([
        expect.objectContaining({
          requestPayloadBytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
          responseStreamBytes:
            Buffer.byteLength(delta, "utf8") + Buffer.byteLength(JSON.stringify(terminal), "utf8"),
          timeToFirstByteMs: expect.any(Number),
        }),
      ]);
    },
  );

  it("bounds activity marks and flag lookups independently of chunk volume", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const readFlags = vi.fn(() => []);
    async function* stream() {
      for (const offset of [0, 1, 29_999, 30_000, 30_001]) {
        now = offset;
        for (let i = 0; i < 1000; i++) {
          yield { type: "thinking_delta", delta: "", partial: {} };
        }
      }
    }
    const wrapped = wrap(
      (() =>
        Object.assign(stream(), {
          result: async () =>
            makeAssistantMessageFixture({
              stopReason: "stop",
              errorMessage: undefined,
              content: [],
            }),
        })) as unknown as StreamFn,
      {
        config: {
          diagnostics: {
            get flags() {
              return readFlags();
            },
          },
        },
      },
    );
    const events = await timeline(async () => {
      const response = await wrapped({} as never, { messages: [] });
      await drain(response);
      await response.result();
    });
    expect(events.map((event) => event.name)).toEqual([
      "provider.request.started",
      "provider.request.activity",
      "provider.request.activity",
      "provider.request",
    ]);
    expect(
      events
        .filter((event) => event.name === "provider.request.activity")
        .map((event) => event.timestamp),
    ).toEqual([new Date(0).toISOString(), new Date(30_000).toISOString()]);
    expect(events.at(-1)).toMatchObject({ attributes: { lastProviderActivityAtMs: 30_001 } });
    expect(events.every((event) => event.runId === "run-1" && event.spanId === "call-1")).toBe(
      true,
    );
    expect(readFlags.mock.calls.length).toBeLessThan(100);
  });

  it("records legacy HTTP metadata without inferring provider acceptance", async () => {
    const onResponse = vi.fn(async () => undefined);
    const response = { status: 200, headers: { "x-request-id": "req-1" } };
    const wrapped = wrap(async (model, _context, options) => {
      await options?.onResponse?.(response, model);
      return completedStream();
    });
    const events = await timeline(async () => {
      const stream = await wrapped({} as never, {} as never, { onResponse });
      await stream.result();
    });
    expect(onResponse).toHaveBeenCalledWith(response, {});
    expect(events.filter((event) => event.type === "provider.request")).toMatchObject([
      { ok: true, status: 200, attributes: { providerAccepted: false } },
    ]);
  });

  it("records SDK acceptance without HTTP metadata", async () => {
    const wrapped = wrap((_model, _context, options) => {
      void notifyProviderStreamOpened({ options, cancelStream: vi.fn() });
      return completedStream();
    });
    const events = await timeline(async () => {
      const stream = await wrapped({} as never, {} as never, {});
      await stream.result();
    });
    expect(events.filter((event) => event.type === "provider.request")).toMatchObject([
      {
        ok: true,
        attributes: { providerAccepted: true, providerAcceptanceKind: "provider_stream_opened" },
      },
    ]);
    expect(events.at(-1)?.status).toBeUndefined();
  });

  it("uses the terminal error status when no HTTP response was observed", async () => {
    const wrapped = wrap((() => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    }) as unknown as StreamFn);
    const events = await timeline(async () => {
      expect(() => wrapped({} as never, {} as never)).toThrow("rate limited");
    });
    expect(events.filter((event) => event.type === "provider.request")).toMatchObject([
      { ok: false, status: 429 },
    ]);
  });

  it.each([true, false])(
    "replaces caller traceparent with the trusted exporter span (resolved=%s)",
    async (resolved) => {
      const trace = createDiagnosticTraceContext({
        traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        spanId: "bbbbbbbbbbbbbbbb",
        traceFlags: "01",
      });
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: () => (resolved ? trace : undefined),
      });
      const source = vi.fn<StreamFn>().mockImplementation(() => completedStream());
      const caller = {
        headers: { "X-Custom": "kept", TraceParent: "untrusted" },
        sessionId: "provider-session",
      };
      const response = await wrap(source)({} as never, {} as never, caller);
      await response.result();
      expect(source.mock.calls[0]?.[2]).toMatchObject({
        sessionId: "provider-session",
        requestId: "call-1",
        headers: resolved
          ? { "X-Custom": "kept", traceparent: `00-${trace.traceId}-${trace.spanId}-01` }
          : { "X-Custom": "kept" },
      });
      expect(source.mock.calls[0]?.[2]?.headers).not.toHaveProperty("TraceParent");
      expect(caller.headers).toEqual({ "X-Custom": "kept", TraceParent: "untrusted" });
    },
  );

  it("fires frozen sanitized hooks for errors", async () => {
    const { started, ended } = hooks();
    const secret = "secret response with Bearer sk-test-secret-value";
    async function* stream() {
      yield { type: "text", text: secret };
      yield {
        type: "error",
        error: { role: "assistant", stopReason: "error", errorMessage: secret },
      };
    }
    const budget = {
      contextTokenBudget: 150_000,
      contextWindowSource: "modelsConfig" as const,
      contextWindowReferenceTokens: 200_000,
    };
    const events = await collect(async () => {
      await drain(
        await wrap(
          (() =>
            Object.assign(stream(), {
              result: async () => makeAssistantMessageFixture({ errorMessage: secret }),
            })) as unknown as StreamFn,
          {
            sessionKey: "session-key",
            sessionId: "session-id",
            transport: "http",
            ...budget,
          },
        )({} as never, {} as never),
      );
    });
    expect(events.map((event) => event.type)).toEqual(["model.call.started", "model.call.error"]);
    expect(started).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(budget),
      expect.objectContaining({ ...budget, sessionKey: "session-key", modelProviderId: "openai" }),
    );
    expect(ended).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...budget,
        outcome: "error",
        durationMs: expect.any(Number),
        responseStreamBytes: expect.any(Number),
        timeToFirstByteMs: expect.any(Number),
      }),
      expect.objectContaining({ runId: "run-1" }),
    );
    expect(Object.isFrozen(started.mock.calls[0]?.[0])).toBe(true);
    expect(Object.isFrozen(started.mock.calls[0]?.[1])).toBe(true);
    expect(Object.isFrozen(started.mock.calls[0]?.[1].trace)).toBe(true);
    expect(JSON.stringify([started.mock.calls, ended.mock.calls])).not.toContain(secret);
  });
});

describe("suppressed reasoning diagnostics", () => {
  it("does not report a configuration mismatch when a thinking model hides reasoning", async () => {
    const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
    await completeSuppressedReasoning({ reasoning: true });
    expect(warning).not.toHaveBeenCalled();
  });

  beforeEach(() => resetDiagnosticSessionStateForTest());
  afterEach(() => {
    resetDiagnosticSessionStateForTest();
    vi.restoreAllMocks();
  });

  it.each([
    { stopReason: "stop" as const, iterate: false },
    { stopReason: "error" as const, iterate: true },
  ])("warns once per model/session for suppressed reasoning ($stopReason)", async (mode) => {
    const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
    await completeSuppressedReasoning({ ...mode, suppressed: false });
    expect(warning).not.toHaveBeenCalled();
    await completeSuppressedReasoning({
      ...mode,
      sessionId: null,
      sessionKey: "agent:main:reasoning-fixture",
    });
    await completeSuppressedReasoning({ ...mode, sessionKey: "agent:main:reasoning-fixture" });
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        '"ollama/qwen3:4b" emitted reasoning while configured reasoning: false',
      ),
    );
    expect(warning.mock.calls[0]?.[0]).toContain("Set reasoning: true");
    expect(warning.mock.calls[0]?.[0]).toContain("non-thinking model");
    expect(warning.mock.calls[0]?.[0]).not.toContain("wire-model");

    await completeSuppressedReasoning({ ...mode, model: "qwen3:8b" });
    await completeSuppressedReasoning({
      ...mode,
      sessionId: "session-2",
      sessionKey: "agent:main:reasoning-fixture",
    });
    expect(warning).toHaveBeenCalledTimes(3);
  });

  it("bounds per-session observations without forgetting already warned models", async () => {
    const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
    for (let index = 0; index < 20; index += 1) {
      await completeSuppressedReasoning({ model: `fixture-${index}` });
    }
    expect(warning).toHaveBeenCalledTimes(16);
    await completeSuppressedReasoning({ model: "fixture-0" });
    expect(warning).toHaveBeenCalledTimes(16);
  });
});

it.each(["finished", "broken off", "stopped"] as const)(
  "reports the usage of a %s reply once",
  async (ending) => {
    const reply = makeAssistantMessageFixture({
      stopReason: ending === "broken off" ? "error" : "stop",
    });
    reply.usage = { ...reply.usage, input: 10, cacheRead: 990, totalTokens: 1_000 };
    const source = createAssistantMessageEventStream();
    source.push({ type: "start", partial: reply });
    if (ending === "finished") {
      source.push({ type: "done", reason: "stop", message: reply });
    } else if (ending === "broken off") {
      source.push({ type: "error", reason: "error", error: reply });
    }
    const onReplyUsage = vi.fn();
    const stream = await wrap(() => source, { onReplyUsage })(
      responsesModel(),
      { messages: [] },
      {},
    );
    for await (const event of stream) {
      if (ending === "stopped" && event.type === "start") {
        break;
      }
    }
    if (ending !== "stopped") {
      await stream.result();
    }
    expect(onReplyUsage.mock.calls).toEqual([[reply.usage]]);
  },
);
