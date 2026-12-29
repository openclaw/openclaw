import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { notifyProviderStreamOpened } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
} from "openclaw/plugin-sdk/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareModelRequestBody } from "../../../../packages/ai/src/transports/model-request-body.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import * as agentEvents from "../../../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../../infra/agent-run-registry.js";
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
import { activityByRef, activityByRunId } from "../../../logging/diagnostic-run-activity-state.js";
import {
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../../../logging/diagnostic-run-activity.js";
import {
  diagnosticSessionStates,
  readModelReasoningWarning,
  resetDiagnosticSessionStateForTest,
} from "../../../logging/diagnostic-session-state.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../../plugins/hooks.test-fixtures.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { forceFullGc } from "../../../test-utils/retention.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { log } from "../logger.js";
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
  suppressSessionActivity?: boolean;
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
    suppressSessionActivity: params.suppressSessionActivity,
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

  it.each(["stop", "error"] as const)(
    "emits correlated %s diagnostics without registering auxiliary session activity",
    async (stopReason) => {
      const sessionKey = "agent:main:auxiliary";
      const message = makeAssistantMessageFixture({
        stopReason,
        content: [{ type: "text", text: "ok" }],
      });
      const source = createAssistantMessageEventStream();
      source.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
      const wrapped = wrap(() => source, { sessionKey, suppressSessionActivity: true });
      const progress = vi.fn();
      onInternalDiagnosticEvent(progress, { include: ["run.progress"] });
      const diagnostics = await collect(async () => {
        const stream = await wrapped(responsesModel(), { messages: [] });
        const iterator = stream[Symbol.asyncIterator]();
        expect(await iterator.next()).toMatchObject({ value: { type: "text_delta", delta: "ok" } });
        await waitForDiagnosticEventsDrained();
        expect(progress).not.toHaveBeenCalled();
        expect(activityByRef.size).toBe(0);
        expect(activityByRunId.size).toBe(0);
        source.end(message);
        expect((await iterator.next()).done).toBe(true);
        expect(await stream.result()).toBe(message);
      });
      const identity = { sessionKey, runId: "run-1", callId: "call-1" };
      expect(diagnostics).toMatchObject([
        { type: "model.call.started", ...identity },
        { type: stopReason === "stop" ? "model.call.completed" : "model.call.error", ...identity },
      ]);
      expect(progress).not.toHaveBeenCalled();
      expect(activityByRef.size).toBe(0);
      expect(activityByRunId.size).toBe(0);
    },
  );

  it.each(["stop", "error"] as const)(
    "suppresses run status for a session request ending in %s while preserving diagnostics",
    async (stopReason) => {
      const sessionKey = "agent:main:status-suppressed";
      const runId = "status-suppressed-run";
      const requestId = "status-suppressed-request";
      const onAgentEvent = vi.fn();
      const emitAgentEvent = vi.spyOn(agentEvents, "emitAgentEvent");
      const onProviderWait = vi.fn();
      const signal = new AbortController().signal;
      const addAbortListener = vi.spyOn(signal, "addEventListener");
      const message = makeAssistantMessageFixture({ stopReason, content: [] });
      registerAgentRunContext(runId, { sessionKey });
      try {
        const wrapped = wrap(
          (_model, _context, options) => {
            const transport = getModelTransportContext();
            expect(transport).toMatchObject({
              sessionKey,
              runId,
              requestId,
              priority: "background",
              maxRetryDelayMs: 500,
              timeoutMs: 1_000,
            });
            expect(transport?.onRateLimitWait).toBeUndefined();
            expect(options?.onProviderWait).toBe(onProviderWait);
            options?.onProviderWait?.("response");
            expect(getAgentRunContext(runId)?.localModelWait).toBeUndefined();
            const stream = createAssistantMessageEventStream();
            stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
            stream.end(message);
            return stream;
          },
          {
            sessionKey,
            runId,
            nextCallId: () => requestId,
            priority: "background",
            suppressRunStatusEvents: true,
            onAgentEvent,
          },
        );
        let events: Record<string, unknown>[] = [];
        const diagnostics = await collect(async () => {
          events = await timeline(async () => {
            const stream = await wrapped(
              responsesModel(),
              { messages: [] },
              {
                onProviderWait,
                signal,
                maxRetryDelayMs: 500,
                timeoutMs: 1_000,
              },
            );
            await drain(stream);
            expect(await stream.result()).toBe(message);
          });
        });
        expect(addAbortListener).not.toHaveBeenCalled();
        expect(onProviderWait.mock.calls).toEqual([["response"]]);
        expect(emitAgentEvent).not.toHaveBeenCalled();
        expect(onAgentEvent).not.toHaveBeenCalled();
        const identity = { sessionKey, runId, callId: requestId };
        expect(diagnostics).toMatchObject([
          { type: "model.call.started", ...identity },
          {
            type: stopReason === "stop" ? "model.call.completed" : "model.call.error",
            ...identity,
          },
        ]);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "provider.request.started", runId, spanId: requestId }),
            expect.objectContaining({
              name: "provider.request",
              runId,
              spanId: requestId,
              ok: stopReason === "stop",
            }),
          ]),
        );
      } finally {
        clearAgentRunContext(runId);
      }
    },
  );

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

  it.each(["disabled", "unobserved", "unrelated"] as const)(
    "skips unconsumed prompt and byte statistics when diagnostics are %s",
    async (mode) => {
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
      expect(requestSerialized).not.toHaveBeenCalled();
      expect(chunkSerialized).not.toHaveBeenCalled();
      expect(resultSerialized).not.toHaveBeenCalled();
      expect(onTerminal).toHaveBeenCalledOnce();
      expect(onSucceeded).toHaveBeenCalledOnce();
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
    },
  );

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

  it.each([true, false])(
    "warns once per auxiliary call while preserving foreground deduplication (iterate=%s)",
    async (iterate) => {
      const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
      const params = { iterate, sessionId: null, sessionKey: "agent:main:reasoning-fixture" };
      for (const count of [1, 2]) {
        await completeSuppressedReasoning({ ...params, suppressSessionActivity: true });
        expect(warning).toHaveBeenCalledTimes(count);
        expect(warning).toHaveBeenLastCalledWith(
          expect.stringContaining(
            '"ollama/qwen3:4b" emitted reasoning while configured reasoning: false',
          ),
        );
        expect(diagnosticSessionStates.size).toBe(0);
        expect(readModelReasoningWarning()).toBeUndefined();
      }

      await completeSuppressedReasoning(params);
      expect(warning).toHaveBeenCalledTimes(3);
      expect(warning).toHaveBeenLastCalledWith(warning.mock.calls[0]?.[0]);
      expect(diagnosticSessionStates.size).toBe(1);
      expect(readModelReasoningWarning()).toBe(warning.mock.calls[0]?.[0]);
      await completeSuppressedReasoning(params);
      expect(warning).toHaveBeenCalledTimes(3);
      expect(readModelReasoningWarning()).toBe(warning.mock.calls[0]?.[0]);
    },
  );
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
