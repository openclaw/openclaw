import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatEventSchema } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { buildAgentRunTerminalOutcome } from "../agents/agent-run-terminal-outcome.js";
import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import {
  createAgentAttemptLifecycleCallbacks,
  type AgentAttemptLifecycleState,
} from "../agents/command/attempt-callbacks.js";
import { createAgentCommandLifecycle } from "../agents/command/lifecycle.js";
import { createSubscribedSessionHarness } from "../agents/embedded-agent-subscribe.e2e-harness.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../agents/internal-runtime-context.js";
import { createAgentLifecycleTerminalBackstop } from "../auto-reply/reply/agent-lifecycle-terminal.js";
import {
  emitAgentEvent as emitRuntimeAgentEvent,
  emitAgentEventForOwner,
  emitAgentEventForRunContext,
  getAgentEventLifecycleGeneration,
  onAgentRuntimeEvent,
  resetAgentEventsForTest,
  withAgentRunLifecycleGeneration,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import {
  clearAgentRunContext as clearRegisteredAgentRunContext,
  claimAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "../infra/agent-run-registry.js";
import { subscribePluginSessionsChanged } from "../plugins/services.test-support.js";
import { internalTurnRunProjection } from "../sessions/input-provenance.js";
import { GatewayClientRegistry } from "./server/client-registry.js";

const persistGatewaySessionLifecycleEventMock = vi.fn();
const loadGatewaySessionLifecycleSnapshotMock = vi.hoisted(() => vi.fn());
const logErrorMock = vi.fn();
const logWarnMock = vi.fn();
const loadGatewaySessionRow = vi.hoisted(() => vi.fn());
const emptySessionLookup = vi.hoisted(() => () => ({
  cfg: {},
  agentId: "main",
  storePath: "/tmp/sessions.json",
  store: {},
  entry: undefined,
  canonicalKey: "session-1",
  storeKeys: ["session-1"],
  legacyKey: undefined,
}));

vi.mock("../logger.js", () => ({
  logError: (...args: unknown[]) => logErrorMock(...args),
  logWarn: (...args: unknown[]) => logWarnMock(...args),
}));

vi.mock("../config/io.js", () => ({
  getRuntimeConfig: vi.fn(() => ({})),
}));

// mock-isolation: Reuse controlled session state without admitting a worker database.
vi.mock("./session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: async () => emptySessionLookup(),
}));

import { waitForFast } from "../../test/helpers/vitest-wait.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { makeClient, registerNodeSession } from "./node-registry.test-helpers.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import {
  agentBroadcastCalls,
  answerCandidate,
  chatBroadcastCalls,
  createAgentEventTestHarness,
  widgetResult,
  type AgentEventTestHarnessOptions,
} from "./server-chat.agent-events.test-harness.js";
import {
  registerBoundedWidgetSnapshotsTest,
  subscribeAgentEvents,
} from "./server-chat.agent-events.test-helpers.js";
import { createChatAbortMarker, type AgentEventHandlerOptions } from "./server-chat.js";
import { broadcastChatFinal } from "./server-methods/chat-broadcast.js";
import { createGatewayNodeSessionRuntime } from "./server-node-session-runtime.js";
import * as sessionEventRows from "./session-event-prepared-row.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";

describe("agent event handler", () => {
  let lineageProjection: ReturnType<typeof createSessionRowProjectionFixture> | undefined;
  beforeEach(() => {
    lineageProjection = undefined;
    resetAgentEventsForTest({ preserveListeners: true });
    vi.mocked(getRuntimeConfig).mockReturnValue({});
    vi.mocked(loadGatewaySessionRow).mockReset().mockReturnValue(null);
    loadGatewaySessionLifecycleSnapshotMock
      .mockReset()
      .mockImplementation((sessionKey, options) => ({
        row: options
          ? loadGatewaySessionRow(sessionKey, options)
          : loadGatewaySessionRow(sessionKey),
      }));
    persistGatewaySessionLifecycleEventMock.mockReset().mockResolvedValue(undefined);
    logErrorMock.mockReset();
    logWarnMock.mockReset();
  });

  afterEach(() => {
    lineageProjection?.dispose();
    vi.useRealTimers();
    resetAgentEventsForTest({ preserveListeners: true });
  });

  function createHarness(params?: AgentEventTestHarnessOptions) {
    const projection = lineageProjection;
    return createAgentEventTestHarness({
      ...params,
      loadGatewaySessionLifecycleSnapshotForEvent: loadGatewaySessionLifecycleSnapshotMock,
      persistGatewaySessionLifecycleEventForEvent: persistGatewaySessionLifecycleEventMock,
      getSessionRowProjection: () => projection,
    });
  }

  function claimOwnedRun(runId: string, context: Parameters<typeof claimAgentRunContext>[1]) {
    return expectDefined(
      claimAgentRunContext(runId, context, { exclusive: true, trackOwner: true }),
      "run owner claim",
    );
  }

  it("resolves each synchronous streamed event once while keeping routing current", () => {
    let sessionKey = "agent:main:first";
    const resolveSessionKeyForRun = vi.fn(() => sessionKey);
    const h = createHarness({ resolveSessionKeyForRun });
    onTestFinished(async () => {
      await h.handler.dispose();
      h.chatRunState.clear();
    });
    const expected = [];
    for (let seq = 1; seq <= 12; seq++) {
      if (seq === 7) {
        sessionKey = "agent:main:second";
      }
      const stream = seq % 2 ? "assistant" : "thinking";
      const data = { text: `fragment ${seq}` };
      expect(h.emit("streamed-run", stream, data, { seq })).toBeUndefined();
      expected.push({ runId: "streamed-run", sessionKey, stream, seq, data });
    }
    expect(h.agent().map(([, payload]) => payload)).toMatchObject(expected);
    expect(resolveSessionKeyForRun).toHaveBeenCalledTimes(12);
  });

  it("projects successful widgets into live assistant snapshots without final text", async () => {
    const h = createHarness();
    h.registerNamed("widgets", {
      chatSendTiming: {
        ackedAtMs: 0,
        receivedAtMs: 0,
        dispatchStartedAtMs: 0,
        connId: "conn-widgets",
      },
    });
    await h.emitMany("run-widgets", [
      ["tool", { phase: "result", name: "show_widget", result: widgetResult("alpha") }],
      ["tool", { phase: "result", name: "show_widget", result: widgetResult("beta").content }],
      ["tool", { phase: "result", name: "show_widget", result: widgetResult("alpha") }],
      ["assistant", { text: "" }],
      ["lifecycle", { phase: "end" }],
    ]);

    const content = ["alpha", "beta"].map((id) => ({
      type: "canvas",
      preview: {
        kind: "canvas",
        surface: "assistant_message",
        render: "url",
        title: id,
        url: `/__openclaw__/canvas/documents/${id}/index.html`,
        viewId: id,
        sandbox: "scripts",
      },
      rawText: null,
    }));
    expect(h.chat().at(-1)?.[1]).toMatchObject({
      message: { role: "assistant", content },
    });
    for (const [, payload] of h.chat()) {
      expect(payload.message?.content).toEqual(content);
      expect(Value.Check(ChatEventSchema, payload)).toBe(true);
    }
    expect(h.nodeChat().at(-1)?.[2].message.content).toEqual(content);
    expect(
      h.broadcastToConnIds.mock.calls.filter(([event]) => event === "chat.send_timing"),
    ).toEqual([
      [
        "chat.send_timing",
        expect.objectContaining({
          phase: "first-assistant-event",
          runId: "client-widgets",
          sessionKey: "session-widgets",
        }),
        new Set(["conn-widgets"]),
        { dropIfSlow: true },
      ],
    ]);

    h.registerNamed("widgets");
    h.broadcast.mockClear();
    await h.emitMany("run-widgets", [
      ["assistant", { text: "Next turn." }],
      ["lifecycle", { phase: "end" }],
    ]);
    expect(h.chat().at(-1)?.[1]).toMatchObject({
      message: { content: [{ type: "text", text: "Next turn." }] },
    });
  });

  registerBoundedWidgetSnapshotsTest({ createHarness, widgetResult, logWarnMock });

  it("drops failed-attempt widgets before a runtime retry succeeds", async () => {
    vi.useFakeTimers();
    const h = createHarness({ lifecycleErrorRetryGraceMs: 100 });
    h.registerNamed("widgets");
    await h.emitMany("run-widgets", [
      ["tool", { phase: "result", name: "show_widget", result: widgetResult("failed-attempt") }],
      ["lifecycle", { phase: "error", error: "retryable failure" }],
      ["tool", { phase: "result", name: "show_widget", result: widgetResult("retried") }],
      ["lifecycle", { phase: "end" }],
    ]);
    expect(h.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { content: [{ type: "canvas", preview: { viewId: "retried" } }] },
    });
    expect(vi.getTimerCount()).toBe(0);
    await h.handler.dispose();
  });

  it("retires tool-only widgets when a new owner reuses the run before assistant text", async () => {
    const h = createHarness();
    const runId = "widget-owner-reuse";
    const claim = () =>
      claimOwnedRun(runId, { sessionKey: "session-widgets", isControlUiVisible: false });
    const firstClaim = claim();
    let currentClaim = firstClaim;
    h.sessionMessageSubscribers.subscribe("conn-widgets", "session-widgets");
    const stop = subscribeAgentEvents(h.handler);
    const emitWidget = (id: string, owner: string) =>
      emitAgentEventForOwner(
        {
          runId,
          stream: "tool",
          data: { phase: "result", name: "show_widget", result: widgetResult(id) },
        },
        owner,
      );
    try {
      emitWidget("retired", firstClaim);
      releaseAgentRunContext(runId, firstClaim);
      currentClaim = claim();
      emitWidget("fresh", currentClaim);
      emitWidget("late", firstClaim);
      emitAgentEventForOwner({ runId, stream: "lifecycle", data: { phase: "end" } }, currentClaim);
      await stop.drain();
      expect(h.targetedChat().at(-1)?.[1]).toMatchObject({
        state: "final",
        message: { content: [{ type: "canvas", preview: { viewId: "fresh" } }] },
      });
    } finally {
      await stop();
      releaseAgentRunContext(runId, firstClaim);
      releaseAgentRunContext(runId, currentClaim);
      await h.handler.dispose();
      h.chatRunState.clear();
    }
  });

  it("retains standalone warnings and Guardian decisions in the client-owned reconnect snapshot", async () => {
    const h = createHarness();
    h.register("provider-run", "session-1", "client-run");

    await h.emitMany("provider-run", [
      ["notice", { phase: "warning", message: "Custom execution rules were not applied." }],
      [
        "codex_app_server.guardian",
        { phase: "started", reviewId: "network-review", targetItemId: null, status: "inProgress" },
      ],
      [
        "codex_app_server.guardian",
        { phase: "completed", reviewId: "network-review", targetItemId: null, status: "denied" },
      ],
    ]);

    expect(h.inFlight("client-run").events).toMatchObject([
      {
        runId: "client-run",
        sessionKey: "session-1",
        stream: "notice",
        data: { phase: "warning", message: "Custom execution rules were not applied." },
      },
      {
        runId: "client-run",
        sessionKey: "session-1",
        stream: "codex_app_server.guardian",
        data: { phase: "completed", reviewId: "network-review", status: "denied" },
      },
    ]);

    await h.emit(
      "provider-run",
      "codex_app_server.guardian",
      {
        phase: "strict_review_required",
        reviewId: "command-review",
        targetItemId: "command-item",
      },
      { seq: 4 },
    );
    expect(h.inFlight("client-run").events?.at(-1)?.data).toMatchObject({
      phase: "strict_review_required",
      reviewId: "command-review",
    });

    await h.emit(
      "provider-run",
      "codex_app_server.guardian",
      {
        phase: "completed",
        reviewId: "command-review",
        targetItemId: "command-item",
        status: "approved",
      },
      { seq: 5 },
    );
    expect(h.inFlight("client-run").events).not.toContainEqual(
      expect.objectContaining({ data: expect.objectContaining({ reviewId: "command-review" }) }),
    );
  });

  it.each([
    { stream: "assistant", data: { text: "Recovered" } },
    { stream: "tool", data: { phase: "start", name: "read" } },
  ] as const)("clears stale validation diagnostics on $stream progress", async (progressEvent) => {
    const updateRunToolErrorSummary = vi.fn();
    const h = createHarness({ updateRunToolErrorSummary });
    h.register("provider-run", "session-1", "client-run");
    await h.emit(
      "provider-run",
      "tool",
      {
        phase: "result",
        name: "edit",
        isError: true,
        toolErrorSummary: "edit tool validation failed: invalid arguments",
      },
      { ts: 1_000 },
    );
    expect(updateRunToolErrorSummary).toHaveBeenCalledWith({
      runId: "provider-run",
      clientRunId: "client-run",
      summary: "edit tool validation failed: invalid arguments",
    });
    await h.emit("provider-run", progressEvent.stream, progressEvent.data, {
      seq: 2,
      ts: 1_100,
    });

    expect(updateRunToolErrorSummary).toHaveBeenLastCalledWith({
      runId: "provider-run",
      clientRunId: "client-run",
      summary: undefined,
    });
  });

  const requireRecord = createRequireRecord("object", "label-not-object");

  function expectRecordFields(record: Record<string, unknown>, fields: Record<string, unknown>) {
    for (const [key, value] of Object.entries(fields)) {
      expect(record[key]).toEqual(value);
    }
  }

  function expectPayloadFields(value: unknown, fields: Record<string, unknown>) {
    expectRecordFields(requireRecord(value, "event payload"), fields);
  }

  function expectPayloadDataFields(value: unknown, fields: Record<string, unknown>) {
    const payload = requireRecord(value, "event payload");
    expectRecordFields(requireRecord(payload.data, "event payload data"), fields);
  }

  function requireMockArg(
    mock: ReturnType<typeof vi.fn>,
    index: number,
    argIndex: number,
    label: string,
  ) {
    return expectDefined(mock.mock.calls[index], `${label} call ${index + 1}`)[argIndex];
  }

  function requireMockPayload(
    mock: ReturnType<typeof vi.fn>,
    index: number,
    payloadIndex: number,
    label: string,
  ) {
    return requireRecord(requireMockArg(mock, index, payloadIndex, label), label);
  }

  it("sanitizes only broadcasted assistant buffers while preserving cross-frame tags", async () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const h = createHarness();
    h.registerNamed("lazy-sanitize");

    const deltas = [
      "Visible",
      `\n${INTERNAL_RUNTIME_CONTEXT_BEGIN.slice(0, 20)}`,
      `${INTERNAL_RUNTIME_CONTEXT_BEGIN.slice(20)}\nprivate runtime detail\n`,
      ...Array.from({ length: 16 }, (_, index) => `private fragment ${index}\n`),
      INTERNAL_RUNTIME_CONTEXT_END.slice(0, 18),
      `${INTERNAL_RUNTIME_CONTEXT_END.slice(18)}\nAfter [[reply_`,
      "to_current]] done",
    ];
    for (const [index, delta] of deltas.entries()) {
      now = 10_000 + index;
      await h.emit("run-lazy-sanitize", "assistant", { delta }, { seq: index + 1 });
    }

    expect(h.chat()).toHaveLength(1);
    await h.end("run-lazy-sanitize", deltas.length + 1);

    const payloads = h.chat().map(([, payload]) => payload) as Array<{
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    }>;
    expect(payloads.map((payload) => payload.message?.content?.[0]?.text)).toEqual([
      "Visible",
      "Visible\n\nAfter  done",
      "Visible\n\nAfter  done",
    ]);
    expect(JSON.stringify(payloads)).not.toContain("private runtime detail");
    nowSpy.mockRestore();
  });

  it.each(["rate_limit"])(
    "keeps %s retries transient through long backoff and subsequent assistant output",
    async (reason) => {
      vi.useFakeTimers();
      const h = createHarness();
      h.registerNamed("retry");
      for (let attempt = 2; attempt <= 5; attempt++) {
        await h.emit(
          "run-retry",
          "lifecycle",
          {
            phase: "finishing",
            error: "provider rate limit",
          },
          { seq: attempt * 2 },
        );
        await h.emit(
          "run-retry",
          "run_status",
          {
            phase: "retrying",
            attempt,
            maxAttempts: 10,
            reason,
            retryAt: 1_800_000_000_000 + attempt * 30_000,
          },
          { seq: attempt * 2 + 1 },
        );
        vi.advanceTimersByTime(30_000);
      }
      expect(h.chat().map(([, payload]) => payload)).toEqual(
        [2, 3, 4, 5].map((attempt) =>
          expect.objectContaining({
            runId: "client-retry",
            state: "status",
            phase: "starting_model",
            retry: {
              attempt,
              maxAttempts: 10,
              reason,
              retryAt: 1_800_000_000_000 + attempt * 30_000,
            },
          }),
        ),
      );
      expect(h.clearAgentRunContext).not.toHaveBeenCalled();
      expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
      await h.emit("run-retry", "assistant", { text: "I", delta: "I" }, { seq: 12 });
      vi.advanceTimersByTime(500);
      await h.emit("run-retry", "assistant", { text: "I agree", delta: " agree" }, { seq: 13 });
      await h.end("run-retry", 14);
      expect(h.chat().map(([, payload]) => payload.state)).toEqual([
        "status",
        "status",
        "status",
        "status",
        "delta",
        "delta",
        "final",
      ]);
      expect(h.chat().at(-1)?.[1]).toMatchObject({
        runId: "client-retry",
        message: { content: [{ type: "text", text: "I agree" }] },
      });
    },
  );

  it("keeps hidden progress batched while timer callbacks are overdue", async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const h = createHarness();
    const runs = Array.from(
      {
        length: 32,
      },
      (_, index) => {
        const name = `overdue-${index}`;
        const run = {
          runId: `run-${name}`,
          clientRunId: `client-${name}`,
          sessionKey: `session-${name}`,
          recipient: `conn-${name}`,
          chunks: Array.from(
            {
              length: 5,
            },
            (_chunk, step) => `[${index}:${step}]🚀`,
          ),
        };
        h.registerNamed(name);
        registerAgentRunContext(run.runId, {
          sessionKey: run.sessionKey,
          isControlUiVisible: false,
        });
        h.sessionMessageSubscribers.subscribe(run.recipient, run.sessionKey);
        return run;
      },
    );
    const delivery = h.broadcastToConnIds;
    const progressFor = (runId: string) =>
      agentBroadcastCalls(delivery)
        .map(([, payload]) => payload as AgentEventPayload)
        .filter((payload) => payload.runId === runId);
    const chatFor = (runId: string) =>
      chatBroadcastCalls(delivery)
        .map(([, payload]) => payload)
        .filter((payload) => payload.runId === runId);
    const emitStep = async (step: number) => {
      for (const run of runs) {
        const text = run.chunks.slice(0, step + 1).join("");
        await h.emit(run.runId, "item", answerCandidate("shared-item", text), {
          seq: step * 2 + 1,
        });
        await h.emit(
          run.runId,
          "assistant",
          {
            text,
            delta: run.chunks[step],
          },
          {
            seq: step * 2 + 2,
          },
        );
      }
    };
    const leadingFrames = 1;
    try {
      await emitStep(0);
      now += 1;
      await emitStep(1);
      now += 100;
      await emitStep(2);
      for (const run of runs) {
        expect(progressFor(run.clientRunId)).toHaveLength(leadingFrames);
      }
      vi.advanceTimersByTime(75);
      for (const run of runs) {
        const progress = progressFor(run.clientRunId);
        expect(progress).toHaveLength(leadingFrames * 2);
        expect(progress.findLast((event) => event.stream === "item")?.data.progressText).toBe(
          run.chunks.slice(0, 3).join(""),
        );
      }

      now += 200;
      await emitStep(3);
      now += 100;
      await emitStep(4);
      for (const run of runs) {
        expect(progressFor(run.clientRunId)).toHaveLength(leadingFrames * 2);
      }
      vi.advanceTimersByTime(1);
      for (const run of runs) {
        const expected = run.chunks.join("");
        const progress = progressFor(run.clientRunId);
        expect(progress).toHaveLength(leadingFrames * 3);
        expect(progress.findLast((event) => event.stream === "item")?.data).toEqual(
          answerCandidate("shared-item", expected),
        );
        expect(progress.every((event) => event.sessionKey === run.sessionKey)).toBe(true);
        expect(
          progress
            .filter((event) => event.stream === "assistant")
            .map((event) => event.data.delta)
            .join(""),
        ).toBe("");
        await h.emit(run.runId, "item", answerCandidate("shared-item", expected, "selected"), {
          seq: 11,
        });
        await h.end(run.runId, 12);
        const chat = chatFor(run.clientRunId);
        expect(
          chat
            .filter((payload) => payload.state === "delta")
            .map((payload) => payload.deltaText)
            .join(""),
        ).toBe(expected);
        expect(chat.at(-1)).toMatchObject({
          state: "final",
          message: {
            content: [
              {
                type: "text",
                text: expected,
              },
            ],
          },
        });
        const scopedCalls = delivery.mock.calls.filter(
          ([, payload]) => payload.runId === run.clientRunId,
        );
        for (const [, payload, recipients] of scopedCalls) {
          expect(payload.sessionKey).toBe(run.sessionKey);
          expect(recipients).toEqual(new Set([run.recipient]));
        }
      }
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(h.nodeSendToSession).not.toHaveBeenCalled();
      const completedCalls = delivery.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(delivery).toHaveBeenCalledTimes(completedCalls);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await h.handler.dispose();
      h.chatRunState.clear();
      nowSpy.mockRestore();
    }
  });

  it.each([
    [
      "native item start",
      "item",
      { itemId: "command-1", kind: "command", title: "Command", phase: "start" },
    ],
  ] as const)("flushes candidate and assistant progress before %s", async (_name, stream, data) => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const h = createHarness();
    h.registerNamed("candidate-boundary");
    h.toolEventRecipients.add("run-candidate-boundary", "conn-tools");

    try {
      await h.emitMany("run-candidate-boundary", [
        ["item", answerCandidate("answer-1", "Hel")],
        ["assistant", { text: "Hel", delta: "Hel" }],
        ["item", answerCandidate("answer-1", "Hello")],
        ["assistant", { text: "Hello", delta: "lo" }],
      ]);
      expect(h.agent().length).toBeLessThanOrEqual(2);

      await h.emit("run-candidate-boundary", stream, data, { seq: 5 });
      const delivered = [h.broadcast, h.broadcastToConnIds]
        .flatMap((sink) =>
          sink.mock.calls.flatMap(([event, payload], index) =>
            event === "agent"
              ? [
                  {
                    order: expectDefined(sink.mock.invocationCallOrder[index], "agent call order"),
                    payload: payload as AgentEventPayload,
                  },
                ]
              : [],
          ),
        )
        .toSorted((a, b) => a.order - b.order)
        .map(({ payload }) => payload);
      expect(delivered.filter((payload) => payload.seq >= 3)).toMatchObject([
        { seq: 3, stream: "item", data: answerCandidate("answer-1", "Hello") },
        { seq: 4, stream: "assistant", data: { text: "Hello" } },
        { seq: 5, stream, data },
      ]);
      expect(
        delivered
          .filter((payload) => payload.seq < 5 && payload.stream === "assistant")
          .map((payload) => payload.data.delta)
          .join(""),
      ).toBe("Hello");

      await h.end("run-candidate-boundary", 6);
      const completedCalls = h.broadcast.mock.calls.length;
      vi.advanceTimersByTime(1_000);
      expect(h.broadcast).toHaveBeenCalledTimes(completedCalls);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await h.handler.dispose();
      h.chatRunState.clear();
    }
  });

  it("isolates candidate batches across runs and releases an aborted run before session reuse", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const h = createHarness();
    h.registerNamed("candidate-abort");
    h.registerNamed("candidate-sibling");
    const deliveredFor = (runId: string) =>
      h
        .agent()
        .map(([, payload]) => payload as AgentEventPayload)
        .filter((payload) => payload.runId === runId);

    try {
      for (const [runId, prefix] of [
        ["run-candidate-abort", "Alpha"],
        ["run-candidate-sibling", "Beta"],
      ] as const) {
        await h.emitMany(runId, [
          ["item", answerCandidate("shared-item-id", prefix)],
          ["assistant", { text: prefix, delta: prefix }],
          ["item", answerCandidate("shared-item-id", `${prefix} tail`)],
          ["assistant", { text: `${prefix} tail`, delta: " tail" }],
        ]);
      }
      expect(h.agent().length).toBeLessThanOrEqual(4);
      const siblingBeforeAbort = deliveredFor("client-candidate-sibling");
      await h.emit(
        "run-candidate-abort",
        "item",
        answerCandidate("shared-item-id", "Alpha tail", "superseded"),
        {
          seq: 5,
        },
      );
      await h.emit(
        "run-candidate-abort",
        "lifecycle",
        { phase: "error", aborted: true, stopReason: "rpc" },
        { seq: 6 },
      );
      expect(deliveredFor("client-candidate-sibling")).toEqual(siblingBeforeAbort);
      expect(h.chat().at(-1)?.[1]).toMatchObject({
        runId: "client-candidate-abort",
        state: "aborted",
        message: { content: [{ type: "text", text: "Alpha tail" }] },
      });

      h.register("run-reuse", "session-candidate-abort", "client-reuse");
      await h.emitMany("run-reuse", [
        ["item", answerCandidate("shared-item-id", "Fresh")],
        ["assistant", { text: "Fresh", delta: "Fresh" }],
        ["item", answerCandidate("shared-item-id", "Fresh", "selected")],
        ["lifecycle", { phase: "end" }],
      ]);
      const abortedDeliveries = deliveredFor("client-candidate-abort");
      vi.advanceTimersByTime(75);
      expect(deliveredFor("client-candidate-abort")).toEqual(abortedDeliveries);
      const sibling = deliveredFor("client-candidate-sibling");
      expect(sibling.findLast((payload) => payload.stream === "item")?.data).toEqual(
        answerCandidate("shared-item-id", "Beta tail"),
      );
      expect(
        sibling
          .filter((payload) => payload.stream === "assistant")
          .map((payload) => payload.data.delta)
          .join(""),
      ).toBe("Beta tail");
      await h.emit(
        "run-candidate-sibling",
        "item",
        answerCandidate("shared-item-id", "Beta tail", "selected"),
        { seq: 5 },
      );
      await h.end("run-candidate-sibling", 6);
      expect(
        h
          .chat()
          .map(([, payload]) => payload)
          .filter((payload) => payload.state === "final")
          .map((payload) => [payload.runId, payload.message.content[0].text]),
      ).toEqual([
        ["client-reuse", "Fresh"],
        ["client-candidate-sibling", "Beta tail"],
      ]);
      const completedCalls = h.broadcast.mock.calls.length;
      vi.advanceTimersByTime(1_000);
      expect(h.broadcast).toHaveBeenCalledTimes(completedCalls);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await h.handler.dispose();
      h.chatRunState.clear();
    }
  });

  it("delivers assistant text immediately after buffered thinking", async () => {
    const h = createHarness({ now: 23_000 });
    h.registerNamed("cross-stream");
    await h.emit("run-cross-stream", "thinking", { text: "Think", delta: "Think" });
    h.nowSpy?.mockReturnValue(23_050);
    await h.emit("run-cross-stream", "thinking", { text: "Thinking", delta: "ing" }, { seq: 2 });
    expect(h.agent()).toHaveLength(1);
    expect(h.nodeAgent()).toHaveLength(1);
    h.nowSpy?.mockReturnValue(23_080);
    await h.emit("run-cross-stream", "assistant", { text: "Answer", delta: "Answer" }, { seq: 3 });
    const calls = h.agent();
    expect(calls.map(([, payload]) => payload.stream)).toEqual([
      "thinking",
      "thinking",
      "assistant",
    ]);
    expect(calls.map(([, payload]) => payload.seq)).toEqual([1, 2, 3]);
    expectPayloadDataFields(calls.at(-1)?.[1], { text: "Answer" });
    expectPayloadDataFields(calls[1]?.[1], { delta: "ing" });
    expect(h.nodeAgent()).toHaveLength(3);
    h.nowSpy?.mockRestore();
  });

  it.each([
    {
      name: "media-only snapshot",
      chunks: ["MEDIA:./attachment-catalog-tiny/demo.jpg"],
      split: false,
    },
    {
      name: "split MEDIA directive",
      chunks: ["Prepared the batch.\n  M", "EDIA:./attachment-catalog-tiny/", "demo.jpg"],
      split: true,
    },
  ])("withholds managed media from $name", async ({ chunks, split }) => {
    const h = createHarness({ now: 1_000 });
    h.registerNamed("managed-media");
    for (const [index, chunk] of chunks.entries()) {
      await h.emit(
        "run-managed-media",
        "assistant",
        {
          ...(split ? { delta: chunk } : { text: chunk }),
          ...(index === chunks.length - 1
            ? { managedMediaUrls: ["./attachment-catalog-tiny/demo.jpg"] }
            : {}),
        },
        { seq: index + 1 },
      );
    }
    if (!split) {
      expect(h.chat()).toHaveLength(0);
    }
    await h.end("run-managed-media", chunks.length + 1);
    const payloads = h.chat().map(([, payload]) => payload) as Array<{
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    }>;
    expect(JSON.stringify(payloads)).not.toContain("MEDIA:");
    if (split) {
      expect(payloads.length).toBeGreaterThan(0);
      for (const payload of payloads) {
        const text = payload.message?.content?.[0]?.text ?? "";
        expect(text).not.toMatch(/(?:^|\n)\s*(?:M|ME|MED|MEDI|MEDIA:)/u);
        expect(text).not.toContain("attachment-catalog-tiny");
      }
      expect(payloads.at(-1)?.message?.content?.[0]?.text).toBe("Prepared the batch.");
    } else {
      expect(payloads).toEqual([expect.objectContaining({ state: "final", message: undefined })]);
    }
    h.nowSpy?.mockRestore();
  });

  it.each([{ text: "MEDIA:./image.png", delta: "", mediaUrls: ["./image.png"] }])(
    "preserves ordinary control-like text at completion: $text",
    async (data) => {
      const h = createHarness({ now: 1_000 });
      h.registerNamed("ordinary-media");
      await h.emit("run-ordinary-media", "assistant", data);
      await h.end("run-ordinary-media", 2);
      expect(h.chat().at(-1)?.[1]).toMatchObject({
        state: "final",
        message: { content: [{ text: data.text }] },
      });
      h.nowSpy?.mockRestore();
    },
  );

  it("preserves a glued leading NO_REPLY literal in cumulative chat snapshots", async () => {
    const h = createHarness({
      now: 2_250,
    });
    h.registerNamed("4b");

    await h.emitMany("run-4b", [
      ["assistant", { text: "NO_REPLYThe user" }],
      ["assistant", { text: "NO_REPLYThe user is saying hello" }],
    ]);
    await h.end("run-4b");

    const chatCalls = h.chat();
    const finalPayload = chatCalls.at(-1)?.[1] as {
      message?: { content?: Array<{ text?: string }> };
      state?: string;
    };
    expect(finalPayload.state).toBe("final");
    expect(finalPayload.message?.content?.[0]?.text).toBe("NO_REPLYThe user is saying hello");
    expect(chatCalls[0]?.[1]).toMatchObject({
      message: { content: [{ text: "NO_REPLYThe user" }] },
    });
    expect(h.nodeChat()).toHaveLength(chatCalls.length);
    h.nowSpy?.mockRestore();
  });

  it.each([
    {
      name: "segmented text",
      first: { text: "Before tool call", delta: "Before tool call" },
      next: { text: "After tool call", delta: "\nAfter tool call" },
      delta: {
        deltaText: "\nAfter tool call",
        message: { content: [{ text: "Before tool call\nAfter tool call" }] },
      },
      final: {
        state: "final",
        message: { content: [{ text: "Before tool call\nAfter tool call" }] },
      },
    },
    {
      name: "empty scoped replacement",
      first: { text: "Hello world", itemId: "message-1" },
      next: { text: "", itemId: "message-1" },
      delta: { deltaText: "", replace: true, message: { content: [{ text: "" }] } },
      final: { state: "final", message: undefined },
    },
  ])("flushes $name before final", async ({ first, next, delta, final }) => {
    const h = createHarness({ now: 10_800 });
    h.registerNamed("final-flush");
    await h.emit("run-final-flush", "assistant", first);
    h.nowSpy?.mockReturnValue(10_860);
    await h.emit("run-final-flush", "assistant", next, { seq: 2 });
    await h.end("run-final-flush", 3);
    const calls = h.chat();
    expect(calls).toHaveLength(3);
    expect(calls[1]?.[1]).toMatchObject({ state: "delta", ...delta });
    expect(calls[2]?.[1]).toMatchObject(final);
    expect(h.nodeChat()).toHaveLength(3);
    h.nowSpy?.mockRestore();
  });

  it("advances a pending flush for a burst without speeding up sparse text or losing the tail", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("burst");
    const runId = "run-burst";
    const chunk = "x".repeat(96);
    const text = `start${chunk}${chunk}`;
    await h.emit(runId, "assistant", { text: "start", delta: "start" });
    await h.emit(runId, "assistant", { text: `start${chunk}`, delta: chunk }, { seq: 2 });
    vi.advanceTimersByTime(12);
    await h.emit(runId, "assistant", { text, delta: chunk }, { seq: 3 });
    vi.advanceTimersByTime(27);
    expect(h.deltas()).toEqual(["start"]);
    expect(h.agent()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(h.deltas()).toEqual(["start", chunk + chunk]);
    expect(h.deltas().join("")).toBe(text);
    expect(h.agent()).toHaveLength(2);
    await h.emit(runId, "assistant", { text: `${text}!`, delta: "!" }, { seq: 4 });
    vi.advanceTimersByTime(74);
    expect(h.deltas()).toHaveLength(2);
    expect(h.agent()).toHaveLength(2);
    await h.end(runId, 5);
    vi.advanceTimersByTime(100);
    expect(
      h
        .agent()
        .filter(([, payload]) => payload.stream === "assistant")
        .map(([, payload]) => payload.data.delta),
    ).toEqual(["start", chunk + chunk, "!"]);
    expect(h.deltas()).toEqual(["start", chunk + chunk, "!"]);
    expect(h.deltas().join("")).toBe(`${text}!`);
    expect(h.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { content: [{ text: `${text}!` }] },
    });
  });

  it.each([
    ["assistant", "thinking", 1, 105],
    ["assistant", "thinking", 192, 105],
    ["thinking", "assistant", 192, 75],
  ] as const)(
    "preserves a mixed %s then %s batch with %i assistant chars",
    async (first, second, size, due) => {
      vi.useFakeTimers();
      const h = createHarness();
      h.registerNamed("mixed");
      const runId = "run-mixed";
      await h.emit(runId, "thinking", { text: "T", delta: "T" });
      vi.advanceTimersByTime(30);
      await h.emit(runId, "assistant", { text: "A", delta: "A" }, { seq: 2 });
      for (const [index, stream] of [first, second].entries()) {
        vi.advanceTimersByTime(10);
        const delta = stream === "assistant" ? "x".repeat(size) : "y";
        await h.emit(
          runId,
          stream,
          { text: (stream === "assistant" ? "A" : "T") + delta, delta },
          { seq: index + 3 },
        );
      }
      vi.advanceTimersByTime(due - 51);
      expect(h.agent()).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(h.agent().map(([, event]) => event.seq)).toEqual([1, 2, 3, 4]);
      await h.end(runId, 5);
    },
  );

  it("keeps later assistant items at the steady cadence", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("later");
    const runId = "run-later";
    const first = "a".repeat(300);
    await h.emit(runId, "assistant", { itemId: "a", text: first, delta: first });
    await h.emit(runId, "assistant", { itemId: "b", text: "start", delta: "start" }, { seq: 2 });
    vi.advanceTimersByTime(75);
    const delta = "x".repeat(192);
    await h.emit(runId, "assistant", { itemId: "b", text: "start" + delta, delta }, { seq: 3 });
    vi.advanceTimersByTime(74);
    expect(h.agent()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.agent()).toHaveLength(3);
    await h.end(runId, 4);
  });

  it("batches both appends to a later item after a short opening on both streams", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("short-first");
    const runId = "run-short-first";
    const first = "a".repeat(20);
    await h.emit(runId, "assistant", { itemId: "a", text: first, delta: first });
    await h.emit(runId, "assistant", { itemId: "b", text: "start", delta: "start" }, { seq: 2 });
    vi.advanceTimersByTime(75);
    const delta = "x".repeat(192);
    const text = "start" + delta;
    await h.emit(runId, "assistant", { itemId: "b", text, delta }, { seq: 3 });
    vi.advanceTimersByTime(55);
    await h.emit(runId, "assistant", { itemId: "b", text: text + "!", delta: "!" }, { seq: 4 });
    expect(h.agent()).toHaveLength(2);
    expect(h.deltas()).toHaveLength(2);
    vi.advanceTimersByTime(20);
    expect(h.agent()).toHaveLength(3);
    expect(h.deltas()).toHaveLength(3);
    expect(h.deltas().at(-1)).toBe(delta + "!");
    expect(h.agent().at(-1)?.[1].data.delta).toBe(delta + "!");
    await h.end(runId, 5);
  });

  it("keeps a later replacement item on the ordinary chat deadline", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("replacement");
    const runId = "run-replacement";
    const delta = "x".repeat(192);
    const text = "Next" + delta;
    await h.emit(runId, "assistant", { itemId: "a", text: "start", delta: "start" });
    await h.emit(
      runId,
      "assistant",
      { itemId: "b", text: "Next", replace: true, replaceable: true },
      { seq: 2 },
    );
    expect(h.chat()).toHaveLength(2);
    vi.advanceTimersByTime(10);
    await h.emit(runId, "assistant", { itemId: "b", text, delta }, { seq: 3 });
    vi.advanceTimersByTime(50);
    await h.emit(runId, "assistant", { itemId: "b", text: text + "!", delta: "!" }, { seq: 4 });
    vi.advanceTimersByTime(14);
    expect(h.chat()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.chat()).toHaveLength(3);
    expect(h.deltas().at(-1)).toBe(delta + "!");
    await h.end(runId, 5);
  });

  it("restores the ordinary chat deadline if a second item joins an accelerated batch", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("joined");
    const runId = "run-joined";
    const delta = "x".repeat(192);
    await h.emit(runId, "assistant", { itemId: "a", text: "start", delta: "start" });
    vi.advanceTimersByTime(10);
    await h.emit(runId, "assistant", { itemId: "a", text: "start" + delta, delta }, { seq: 2 });
    vi.advanceTimersByTime(10);
    await h.emit(runId, "assistant", { itemId: "b", text: "Next", delta: "Next" }, { seq: 3 });
    vi.advanceTimersByTime(40);
    await h.emit(runId, "assistant", { itemId: "b", text: "Next!", delta: "!" }, { seq: 4 });
    vi.advanceTimersByTime(14);
    expect(h.deltas()).toEqual(["start"]);
    vi.advanceTimersByTime(1);
    expect(h.deltas()).toEqual(["start", delta + "\n\nNext!"]);
    await h.end(runId, 5);
    vi.advanceTimersByTime(75);
    expect(h.deltas()).toHaveLength(2);
  });

  it("ends opening eligibility when an assistant item starts a new occurrence", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("occurrence");
    const runId = "run-occurrence";
    const delta = "x".repeat(192);
    const text = "start" + delta;
    const item = { itemId: "same", occurrenceId: "second" };
    await h.emit(runId, "assistant", {
      ...item,
      occurrenceId: "first",
      text: "start",
      delta: "start",
    });
    vi.advanceTimersByTime(10);
    await h.emit(runId, "assistant", { ...item, text, delta }, { seq: 2 });
    vi.advanceTimersByTime(50);
    await h.emit(runId, "assistant", { ...item, text: text + "!", delta: "!" }, { seq: 3 });
    vi.advanceTimersByTime(14);
    expect(h.agent()).toHaveLength(1);
    expect(h.deltas()).toEqual(["start"]);
    vi.advanceTimersByTime(1);
    expect(h.agent()).toHaveLength(2);
    expect(h.deltas()).toEqual(["start", delta + "!"]);
    await h.end(runId, 4);
    vi.advanceTimersByTime(100);
    expect(
      h
        .agent()
        .filter(([, payload]) => payload.stream === "assistant")
        .map(([, payload]) => payload.data.delta),
    ).toEqual(["start", delta + "!"]);
    expect(h.deltas()).toEqual(["start", delta + "!"]);
  });

  it.each([
    ["sparse tail", false, "!", 115],
    ["replacement", true, "y".repeat(192), 125],
    ["paused dense stream", false, "y".repeat(192), 150],
  ] as const)(
    "paces a %s after an early send through settlement",
    async (_, replace, tail, due) => {
      vi.useFakeTimers();
      const h = createHarness();
      h.registerNamed("post-burst");
      const runId = "run-post-burst";
      const burst = "x".repeat(192);
      const initial = "start" + burst;
      await h.emit(runId, "assistant", { itemId: "a", text: "start", delta: "start" });
      await h.emit(runId, "assistant", { itemId: "a", text: initial, delta: burst }, { seq: 2 });
      vi.advanceTimersByTime(40);
      expect(h.deltas()).toEqual(["start", burst]);
      expect(h.agent()).toHaveLength(2);
      vi.advanceTimersByTime(10);
      if (replace) {
        await h.emit(
          runId,
          "assistant",
          { itemId: "b", text: "Next", replace: true, replaceable: true },
          { seq: 3 },
        );
      }
      vi.advanceTimersByTime(10);
      const before = h.deltas();
      const count = replace ? 3 : 2;
      expect(h.chat()).toHaveLength(count);
      expect(h.agent()).toHaveLength(count);
      await h.emit(
        runId,
        "assistant",
        { itemId: replace ? "b" : "a", text: (replace ? "Next" : initial) + tail, delta: tail },
        { seq: count + 1 },
      );
      vi.advanceTimersByTime(due - 61);
      expect(h.chat()).toHaveLength(count);
      expect(h.agent()).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(h.deltas()).toEqual([...before, tail]);
      expect(h.agent().at(-1)?.[1].data.delta).toBe(tail);
      await h.end(runId, count + 2);
      vi.advanceTimersByTime(100);
      expect(h.deltas()).toEqual([...before, tail]);
      expect(h.agent().filter(([, payload]) => payload.stream === "assistant")).toHaveLength(
        count + 1,
      );
    },
  );

  it("keeps the normal frame budget after an opening burst", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.registerNamed("frame-budget");
    const runId = "run-frame-budget";
    let text = "start";
    await h.emit(runId, "assistant", { text, delta: text });
    const delta = "y".repeat(300);
    for (let seq = 2; seq <= 5; seq++) {
      text += delta;
      await h.emit(runId, "assistant", { text, delta }, { seq });
      vi.advanceTimersByTime(40);
    }
    const frames = ["start", delta, delta.repeat(3)];
    expect(h.deltas()).toEqual(frames);
    expect(h.agent()).toHaveLength(3);
    await h.end(runId, 6);
    vi.advanceTimersByTime(100);
    expect(
      h
        .agent()
        .filter(([, payload]) => payload.stream === "assistant")
        .map(([, payload]) => payload.data.delta),
    ).toEqual(frames);
    expect(h.deltas()).toEqual(frames);
    expect(h.deltas().join("")).toBe(text);
  });

  it("cancels trailing deltas when gateway chat state is cleared", async () => {
    vi.useFakeTimers();
    let now = 14_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const h = createHarness();
    h.registerNamed("shutdown-trailing");

    await h.emit("run-shutdown-trailing", "assistant", {
      text: "Hello",
      delta: "Hello",
    });
    now = 14_020;
    await h.emit(
      "run-shutdown-trailing",
      "assistant",
      { text: "Hello world", delta: " world" },
      { seq: 2 },
    );
    expect(vi.getTimerCount()).toBe(2);

    h.chatRunState.clear();
    expect(vi.getTimerCount()).toBe(0);
    now = 14_500;
    vi.advanceTimersByTime(1_000);
    expect(h.deltas()).toEqual(["Hello"]);
    expect(h.agent()).toHaveLength(1);
    nowSpy.mockRestore();
  });

  it("keeps item ownership across message-2 correction Hi", async () => {
    const h = createHarness({ now: 11_800 });
    h.registerNamed("item-correction");
    await h.emit("run-item-correction", "assistant", {
      itemId: "message-1",
      text: "Hello",
      delta: "Hello",
    });
    await h.emit(
      "run-item-correction",
      "assistant",
      { itemId: "message-2", text: "Hi", replace: true, replaceable: true },
      { seq: 2 },
    );
    await h.end("run-item-correction", 3);

    const final = { state: "final", message: { content: [{ type: "text", text: "Hi" }] } };
    expect(h.chat().at(-1)?.[1]).toMatchObject(final);
    expect(h.nodeChat().at(-1)?.[2]).toMatchObject(final);
    h.nowSpy?.mockRestore();
  });

  it("keeps chat frames identical for native appends, item switches, and corrections", async () => {
    const rows = [
      { itemId: "one", text: "Start\n", delta: "Start\n" },
      { itemId: "one", text: "Start\nMore", delta: "More", base: "Start\n" },
      { itemId: "two", text: "\nSecond \uD83D", delta: "\nSecond \uD83D" },
      { itemId: "two", text: "\nSecond 🚀", delta: "\uDE80", base: "\nSecond \uD83D" },
      {
        itemId: "two",
        text: "\nSecond 🚀\nMEDIA:./plot.png\n",
        delta: "\nMEDIA:./plot.png\n",
        base: "\nSecond 🚀",
        managedMediaUrls: ["./plot.png"],
      },
      { itemId: "one", text: "Start\nMore again", delta: " again", base: "Start\nMore" },
      { itemId: "draft", text: "Draft.", replace: true, replaceable: true },
      { itemId: "draft", text: "Draft. More", delta: " More", base: "Draft." },
      { itemId: "draft", text: "Final.", replace: true },
    ];
    async function replay(useAppendBase: boolean) {
      resetAgentEventsForTest({ preserveListeners: true });
      const runId = "run-native-append-parity";
      const h = createHarness({ now: 20_000 });
      h.register(runId, "session-native-append-parity", runId);
      const unsubscribe = subscribeAgentEvents(h.handler);
      try {
        for (const [index, { base, ...data }] of rows.entries()) {
          h.nowSpy?.mockReturnValue(20_000 + index * 100);
          emitRuntimeAgentEvent({
            runId,
            stream: "assistant",
            data,
            assistantAppendBase: useAppendBase ? base : undefined,
          });
          h.chatRunState.flushPendingText(runId);
        }
        emitRuntimeAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
        await unsubscribe.drain();
        expect(h.chat().at(-1)?.[1]).toMatchObject({
          state: "final",
          message: { content: [{ text: "Final." }] },
        });
        expect(h.deltas()).toContain("More");
        expect(JSON.stringify(h.agent())).not.toContain("assistantAppendBase");
        return JSON.stringify(h.chat());
      } finally {
        await unsubscribe();
        await h.handler.dispose();
        h.chatRunState.clear();
        h.nowSpy?.mockRestore();
      }
    }
    expect(await replay(true)).toBe(await replay(false));
  });

  it("flushes buffered chat delta before tool start events", async () => {
    let now = 12_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-tool-flush",
    });

    h.registerNamed("tool-flush");
    registerAgentRunContext("run-tool-flush", {
      sessionKey: "session-tool-flush",
      verboseLevel: "off",
    });
    h.toolEventRecipients.add("run-tool-flush", "conn-1");

    await h.emit("run-tool-flush", "assistant", { text: "Before tool" });

    now = 12_050;
    await h.emit("run-tool-flush", "assistant", { text: "Before tool expanded" }, { seq: 2 });

    await h.emit(
      "run-tool-flush",
      "tool",
      { phase: "start", name: "read", toolCallId: "tool-flush-1" },
      { seq: 3 },
    );

    const chatCalls = h.chat();
    expect(chatCalls).toHaveLength(2);
    const flushedPayload = chatCalls[1]?.[1] as {
      state?: string;
      deltaText?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    expect(flushedPayload.state).toBe("delta");
    expect(flushedPayload.deltaText).toBe(" expanded");
    expect(flushedPayload.message?.content?.[0]?.text).toBe("Before tool expanded");
    expect(h.nodeChat()).toHaveLength(2);

    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
    const flushCallIndex = h.broadcast.mock.calls.findIndex((call) => call === chatCalls[1]);
    const flushCallOrder = expectDefined(
      h.broadcast.mock.invocationCallOrder[flushCallIndex],
      "flushed chat delta invocation",
    );
    const toolCallOrder = expectDefined(
      h.broadcastToConnIds.mock.invocationCallOrder[0],
      "tool start invocation",
    );
    expect(flushCallOrder).toBeLessThan(toolCallOrder);
    nowSpy.mockRestore();
  });

  it("drops an expired run audience while preserving current session subscribers", async () => {
    const h = createHarness({ now: 1_000, resolveSessionKeyForRun: () => "session-1" });
    try {
      registerAgentRunContext("run-expired", { sessionKey: "session-1", verboseLevel: "off" });
      h.toolEventRecipients.add("run-expired", "conn-run");
      h.sessionEventSubscribers.subscribe("conn-session");
      h.toolEventRecipients.markFinal("run-expired");
      h.nowSpy!.mockReturnValue(31_000);

      await h.emit("run-expired", "tool", {
        phase: "result",
        name: "read",
        toolCallId: "late-result",
      });

      expect(
        h.broadcastToConnIds.mock.calls.map(([event, , recipients]) => [event, recipients]),
      ).toEqual([["session.tool", new Set(["conn-session"])]]);
    } finally {
      h.nowSpy?.mockRestore();
    }
  });

  it("uses newer session verbose state for in-flight tool events", async () => {
    const cfg = { agents: { entries: { main: {} } } };
    vi.mocked(getRuntimeConfig).mockReturnValue(cfg);
    lineageProjection = createSessionRowProjectionFixture({
      cfg,
      agentId: "main",
      store: {
        "session-1": { sessionId: "session-1", verboseLevel: "on", updatedAt: 1_500 },
      },
    });
    const h = createHarness({
      now: 1_000,
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tool-toggle", {
      sessionKey: "session-1",
      verboseLevel: "off",
    });

    await h.emit("run-tool-toggle", "tool", {
      phase: "start",
      name: "read",
      toolCallId: "t-toggle",
    });

    const nodeToolCalls = h.nodeSendToSession.mock.calls.filter(([, event]) => event === "agent");
    expect(nodeToolCalls).toHaveLength(1);
    const payload = requireRecord(nodeToolCalls[0]?.[2], "node tool payload");
    expect(payload.stream).toBe("tool");
    expectRecordFields(requireRecord(payload.data, "node tool payload data"), {
      phase: "start",
      name: "read",
    });
  });

  it("does not duplicate tool events to clients subscribed by run and session", async () => {
    const runId = "provider-tool";
    const sessionKey = "session-dedupe";
    loadGatewaySessionRow.mockReturnValue({
      key: sessionKey,
      sessionId: "session-dedupe-id",
      label: "Tool session",
      lastAssistantMessage: "Previous answer",
    });
    const h = createHarness({ resolveSessionKeyForRun: () => sessionKey });
    h.register(runId, sessionKey, "client-tool", { agentId: "work" });
    registerAgentRunContext(runId, { sessionKey, verboseLevel: "off" });
    h.toolEventRecipients.add(runId, "conn-overlap");
    h.toolEventRecipients.add(runId, "conn-run-only");
    h.sessionEventSubscribers.subscribe("conn-overlap");
    h.sessionEventSubscribers.subscribe("conn-session-only");
    await h.emit(
      runId,
      "tool",
      {
        phase: "start",
        name: "exec",
        toolCallId: "tool-session-dedupe-1",
        args: { command: "echo hi" },
      },
      { ts: 1_234 },
    );
    expect(
      h.broadcastToConnIds.mock.calls.map(([event, payload, recipients, options]) => [
        event,
        payload.runId,
        payload.agentId,
        new Set([...recipients].filter((id) => !options?.excludeConnIds?.has(id))),
      ]),
    ).toEqual([
      ["agent", "client-tool", "work", new Set(["conn-overlap", "conn-run-only"])],
      ["session.tool", "client-tool", "work", new Set(["conn-session-only"])],
    ]);
    const mirror = h.broadcastToConnIds.mock.calls.find(([event]) => event === "session.tool")?.[1];
    expect(mirror).toMatchObject({
      sessionKey,
      runId: "client-tool",
      agentId: "work",
      stream: "tool",
      data: { phase: "start", args: { command: "echo hi" } },
    });
    expect(mirror).not.toHaveProperty("session");
    expect(mirror).not.toHaveProperty("label");
    expect(mirror).not.toHaveProperty("lastAssistantMessage");
  });

  it.each([true, false])(
    "sends tool events without session row fields (visible run: %s)",
    async (isControlUiVisible) => {
      const runId = "run-lean-tool";
      const sessionKey = "session-lean-tool";
      loadGatewaySessionRow.mockReturnValue({
        key: sessionKey,
        sessionId: "session-row-id",
        label: "Tool session",
        childSessions: ["agent:main:child"],
      });
      const h = createHarness();
      h.toolEventRecipients.add(runId, "conn-run");
      h.sessionMessageSubscribers.subscribe("conn-message", sessionKey);
      const subscription = subscribeAgentEvents(h.handler);
      onTestFinished(subscription);
      const emit = (data: Record<string, unknown>) =>
        emitRuntimeAgentEvent({
          runId,
          stream: "tool",
          data: { name: "exec", toolCallId: "lean-1", ...data },
        });
      withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), () => {
        registerAgentRunContext(runId, {
          sessionKey,
          sessionId: "session-lean-id",
          verboseLevel: "full",
          isControlUiVisible,
        });
        emit({ phase: "start" });
        emit({ phase: "update", outputOnly: true });
        clearRegisteredAgentRunContext(runId);
        expect(getAgentRunContext(runId)).toBeUndefined();
        emit({ phase: "result", result: "done" });
      });
      await subscription.drain();

      const clients = h.targetedAgent().map(([, payload]) => payload);
      const nodes = h.nodeAgent().map((call) => call[2]);
      expect(clients.map((payload) => payload.data.phase)).toEqual(["start", "result"]);
      expect(h.targetedAgent().at(-1)?.[2]).toEqual(
        new Set([isControlUiVisible ? "conn-run" : "conn-message"]),
      );
      expect(nodes.map((payload) => payload.data.phase)).toEqual(
        isControlUiVisible ? ["start", "update", "result"] : [],
      );
      for (const payload of [...clients, ...nodes]) {
        expect(payload).toMatchObject({ runId, sessionKey, sessionId: "session-lean-id" });
        expect(payload).not.toHaveProperty("deliverySessionId");
        expect(payload).not.toHaveProperty("session");
        expect(payload).not.toHaveProperty("label");
        expect(payload).not.toHaveProperty("childSessions");
      }
    },
  );

  it.each(["dispatch_action", "mcp_report"])(
    "preserves %s display output while omitting only the dispatcher's raw result mirror",
    async (name) => {
      const runId = "run-dispatch-result";
      const h = createHarness({ resolveSessionKeyForRun: () => "session-dispatch" });
      h.toolEventRecipients.add(runId, "conn-run");
      h.sessionEventSubscribers.subscribe("conn-session");
      const rawResult = {
        content: [{ type: "image", data: "raw-image-data", mimeType: "image/png" }],
        structuredContent: { report: "full structured report" },
      };
      const result = {
        content: [
          { type: "text", text: "bounded display output" },
          { type: "image", bytes: 123, omitted: true, mimeType: "image/png" },
        ],
        details: {
          tool: { id: "mcp_report", name: "mcp_report", source: "mcp" },
          result: rawResult,
          status: "error",
          permissionMissing: "screenRecording",
        },
      };
      await h.emit(runId, "tool", {
        phase: "result",
        name,
        toolCallId: "dispatch-result-1",
        result,
        isError: true,
      });
      expect(h.broadcastToConnIds.mock.calls.map(([event]) => event)).toEqual([
        "agent",
        "session.tool",
      ]);
      for (const [, payload] of h.broadcastToConnIds.mock.calls) {
        expect(payload.data).toMatchObject({
          phase: "result",
          name,
          toolCallId: "dispatch-result-1",
          isError: true,
        });
        expect(payload.data.result).toEqual({
          content: result.content,
          details:
            name === "dispatch_action"
              ? { status: "error", permissionMissing: "screenRecording" }
              : result.details,
        });
      }
      expect(result.details.result).toBe(rawResult);
      expect(result.details.tool.id).toBe("mcp_report");
    },
  );

  it("broadcasts terminal session status to session subscribers on lifecycle end", async () => {
    const runId = "provider-run";
    const clientRunId = "client-run";
    const sessionKey = "session-finished";
    vi.mocked(loadGatewaySessionRow).mockReturnValue({
      key: sessionKey,
      kind: "direct",
      updatedAt: 1_700,
      status: "done",
      startedAt: 900,
      endedAt: 1_700,
      runtimeMs: 800,
      abortedLastRun: false,
    });
    const resolveSessionActiveRunState = vi
      .fn<NonNullable<AgentEventHandlerOptions["resolveSessionActiveRunState"]>>()
      .mockReturnValueOnce({ active: true, runIds: [runId] })
      .mockReturnValue({ active: false, runIds: [] });
    const h = createHarness({
      resolveSessionKeyForRun: () => sessionKey,
      resolveSessionActiveRunState,
    });
    h.sessionEventSubscribers.subscribe("conn-session");
    h.register(runId, sessionKey, clientRunId);
    registerAgentRunContext(runId, { sessionKey, verboseLevel: "off" });
    await h.emitMany(runId, [
      ["lifecycle", { phase: "start", startedAt: 900 }, { ts: 1_000 }],
      ["lifecycle", { phase: "end", startedAt: 900, endedAt: 1_700 }, { seq: 2, ts: 1_800 }],
    ]);
    await waitForFast(() => expect(h.changes()).toHaveLength(2));
    const changes = h.changes();
    expectPayloadFields(changes[0]?.[1], {
      sessionKey,
      phase: "start",
      hasActiveRun: true,
      activeRunIds: [runId],
    });
    expectPayloadFields(changes[1]?.[1], {
      sessionKey,
      phase: "end",
      hasActiveRun: false,
      activeRunIds: [],
      status: "done",
      startedAt: 900,
      endedAt: 1_700,
      runtimeMs: 800,
      updatedAt: 1_700,
      abortedLastRun: false,
    });
    expect(resolveSessionActiveRunState).toHaveBeenCalledWith({
      requestedKey: sessionKey,
      canonicalKey: sessionKey,
    });
    const persistParams = requireRecord(
      persistGatewaySessionLifecycleEventMock.mock.calls.find(
        ([params]) => params.event.data.phase === "end",
      )?.[0],
      "terminal persistence",
    );
    expect(persistParams.sessionKey).toBe(sessionKey);
    expect(persistParams.clientRunId).toBe(clientRunId);
    const event = requireRecord(persistParams.event, "persisted event");
    expectRecordFields(event, { runId });
    expect(requireRecord(event.data, "lifecycle data").phase).toBe("end");
    expect(h.clearTrackedActiveRun).toHaveBeenCalledWith({ runId, clientRunId, sessionKey });
    const terminalCallIndex = h.broadcastToConnIds.mock.calls.indexOf(
      expectDefined(changes[1], "terminal session publication"),
    );
    expect(h.clearTrackedActiveRun.mock.invocationCallOrder[0]).toBeLessThan(
      h.broadcastToConnIds.mock.invocationCallOrder[terminalCallIndex] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("publishes run lifecycle changes to plugins without websocket subscribers", async () => {
    const sessionKey = "agent:main:headless-run";
    const received = vi.fn();
    const unsubscribe = subscribePluginSessionsChanged(received);
    const publisher = createGatewayBroadcaster({ clients: new GatewayClientRegistry() });
    const h = createHarness({
      resolveSessionKeyForRun: () => sessionKey,
    });
    h.broadcastToConnIds.mockImplementation(publisher.broadcastToConnIds);
    registerAgentRunContext("run-headless", { sessionKey, verboseLevel: "off" });

    try {
      await h.emit("run-headless", "lifecycle", { phase: "start", startedAt: 900 });
      await waitForFast(() => {
        expect(received).toHaveBeenCalledWith({ sessionKey, phase: "start" });
      });

      await h.emit(
        "run-headless",
        "lifecycle",
        { phase: "end", startedAt: 900, endedAt: 1_700 },
        { seq: 2, ts: 1_800 },
      );
      await waitForFast(() => {
        expect(received.mock.calls.map(([event]) => event.phase)).toEqual(["start", "end"]);
      });
    } finally {
      unsubscribe();
    }
  });

  it("broadcasts canonical state after concurrent completions persist", async () => {
    let currentRow = {
      key: "session-recovery",
      kind: "direct" as const,
      sessionId: "session-recovery",
      updatedAt: 2_000,
      status: "running" as "done" | "running",
      abortedLastRun: true,
    };
    vi.mocked(loadGatewaySessionRow).mockImplementation(() => currentRow);
    const runA = createDeferred();
    const runB = createDeferred();
    persistGatewaySessionLifecycleEventMock.mockImplementation(
      ({ event }: { event: { runId: string } }) =>
        event.runId === "run-a" ? runA.promise : runB.promise,
    );
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-recovery",
      lifecycleErrorRetryGraceMs: 0,
    });
    h.sessionEventSubscribers.subscribe("conn-session");

    for (const [runId, lifecycleGeneration, seq] of [
      ["run-a", "pre-restart-a", 1],
      ["run-b", "pre-restart-b", 2],
    ] as const) {
      await h.handler({
        runId,
        lifecycleGeneration,
        seq,
        stream: "lifecycle",
        sessionKey: "session-recovery",
        sessionId: "session-recovery",
        ts: 2_100 + seq,
        data: {
          phase: "end",
          endedAt: 2_100 + seq,
        },
      });
    }

    currentRow = { ...currentRow, updatedAt: 2_101 };
    runA.resolve();
    await waitForFast(() => expect(h.changes()).toHaveLength(1));
    expectPayloadFields(requireMockArg(h.broadcastToConnIds, 0, 1, "run-a session snapshot"), {
      status: "running",
      abortedLastRun: true,
      endedAt: null,
      runtimeMs: null,
    });

    currentRow = {
      ...currentRow,
      updatedAt: 2_102,
      status: "done",
      abortedLastRun: false,
    };
    runB.resolve();
    await waitForFast(() => expect(h.changes()).toHaveLength(2));
    expectPayloadFields(requireMockArg(h.broadcastToConnIds, 1, 1, "run-b session snapshot"), {
      status: "done",
      abortedLastRun: false,
    });
  });

  it.each([false, true])(
    "settles failure persistence without delaying another run's final (write fails=%s)",
    async (writeFails) => {
      const persistence = createDeferred();
      persistGatewaySessionLifecycleEventMock.mockReturnValueOnce(persistence.promise);
      const h = createHarness({ resolveSessionKeyForRun: (runId) => `session-${runId}` });
      try {
        await h.emit("failed", "lifecycle", {
          phase: "error",
          error: "runtime connection lost",
          executionSettled: true,
        });
        expect(h.chat()).toEqual([]);

        await h.emit("completed", "lifecycle", { phase: "end" });
        expect(h.chat().map(([, payload]) => [payload.runId, payload.state])).toEqual([
          ["completed", "final"],
        ]);

        if (writeFails) {
          persistence.reject(new Error("disk full"));
        } else {
          persistence.resolve();
        }
        await persistence.promise.catch(() => undefined);
        expect(h.chat().map(([, payload]) => [payload.runId, payload.state])).toEqual([
          ["completed", "final"],
          ["failed", "error"],
        ]);
      } finally {
        persistence.resolve();
        await h.handler.dispose();
      }
    },
  );

  it.each([false, true])(
    "keeps a failure terminal behind transcript publication after persistence settles (owned=%s)",
    async (owned) => {
      const runId = "run-held-transcript-failure";
      const sessionKey = "session-held-transcript-failure";
      const lifecycleGeneration = getAgentEventLifecycleGeneration();
      const claimId = owned ? claimOwnedRun(runId, { sessionKey, lifecycleGeneration }) : undefined;
      const persistence = createDeferred();
      const publication = createDeferred<boolean>();
      persistGatewaySessionLifecycleEventMock.mockReturnValueOnce(persistence.promise);
      const h = createHarness({ resolveSessionKeyForRun: () => sessionKey });
      h.clearAgentRunContext.mockImplementation(clearRegisteredAgentRunContext);
      h.register(runId, sessionKey, runId, { chatSend: true, senderConnId: "sender" });
      h.handler.retireTranscript(
        {
          sessionKey,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Saved partial reply" }],
            __openclaw: { runId, idempotencyKey: "saved-partial" },
            idempotencyKey: "saved-partial",
          },
        },
        publication.promise,
      );
      const event = {
        runId,
        sessionKey,
        lifecycleGeneration,
        ...(claimId ? { contextClaimId: claimId } : {}),
        seq: 1,
        ts: Date.now(),
        stream: "lifecycle" as const,
        data: { phase: "error", error: "Synthetic settled failure", executionSettled: true },
      };
      try {
        await h.handler(event);
        persistence.resolve();
        await waitForFast(() => expect(h.clearAgentRunContext).toHaveBeenCalled());
        expect(h.chat()).toEqual([]);
        expect(h.targetedChat()).toEqual([]);
        expect(h.targetedAgent()).toHaveLength(owned ? 0 : 1);
        if (!owned) {
          expect(h.targetedAgent()[0]?.[1]).toMatchObject({
            stream: "notice",
            data: { phase: "chat_error", message: "Synthetic settled failure" },
          });
        }
        publication.resolve(true);
        await h.handler.dispose();
        await waitForFast(() => expect(h.chat()).toHaveLength(1));
        expect(h.chat()[0]?.[1]).toMatchObject({ runId, state: "error" });
        expect(h.chat()[0]?.[2]).not.toHaveProperty("excludeConnIds");
        expect(h.targetedChat()).toEqual([]);
      } finally {
        persistence.resolve();
        publication.resolve(true);
        await h.handler.dispose();
        if (claimId) {
          releaseAgentRunContext(runId, claimId);
        }
      }
    },
  );

  it("broadcasts a terminal fallback snapshot when persistence fails", async () => {
    vi.mocked(loadGatewaySessionRow).mockReturnValue({
      key: "session-failed-write",
      kind: "direct",
      sessionId: "session-failed-write",
      updatedAt: 2_000,
      status: "running",
      startedAt: 1_000,
      abortedLastRun: false,
    });
    persistGatewaySessionLifecycleEventMock.mockRejectedValueOnce(
      new Error("disk full sk-abcdefghijklmnopqrstuvwxyz123456"),
    );
    const trackTrackedRunTerminalPersistence = vi.fn();
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-failed-write",
      lifecycleErrorRetryGraceMs: 0,
      trackTrackedRunTerminalPersistence,
    });
    h.sessionEventSubscribers.subscribe("conn-session");

    await h.emit(
      "run-failed-write",
      "lifecycle",
      {
        phase: "end",
        endedAt: 2_100,
      },
      { seq: 2, sessionKey: "session-failed-write", sessionId: "session-failed-write", ts: 2_100 },
    );

    await waitForFast(() => expect(h.changes()).toHaveLength(1));
    expectPayloadFields(requireMockArg(h.broadcastToConnIds, 0, 1, "fallback session snapshot"), {
      status: "done",
      updatedAt: 2_100,
      abortedLastRun: false,
    });
    expect(logErrorMock).toHaveBeenCalledTimes(1);
    expect(logErrorMock).toHaveBeenCalledWith(
      "gateway: terminal session persistence failed session=session-failed-write run=run-failed-write error=Error: disk full sk-abc…3456",
    );
    expect(trackTrackedRunTerminalPersistence).toHaveBeenCalledWith({
      runId: "run-failed-write",
      clientRunId: "run-failed-write",
      sessionKey: "session-failed-write",
      sessionId: "session-failed-write",
      persistence: expect.any(Promise),
    });
    expect(trackTrackedRunTerminalPersistence.mock.invocationCallOrder[0]).toBeLessThan(
      h.broadcastToConnIds.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("cancels a deferred old-generation error before a same-id retry", async () => {
    vi.useFakeTimers();
    const runId = "shared-run";
    const sessionKey = "session-recovery";
    let activeLifecycleGeneration = "pre-restart";
    const context = { sessionKey, sessionId: sessionKey };
    registerAgentRunContext(runId, { ...context, lifecycleGeneration: activeLifecycleGeneration });
    const h = createHarness({
      resolveSessionKeyForRun: () => sessionKey,
      lifecycleErrorRetryGraceMs: 100,
      resolveActiveLifecycleGenerationForRun: () => activeLifecycleGeneration,
    });
    h.register(runId, sessionKey, runId);
    const oldEvent = { ...context, lifecycleGeneration: "pre-restart" };
    await h.emit(
      runId,
      "lifecycle",
      {
        phase: "error",
        error: "retryable provider failure",
        endedAt: 2_000,
      },
      { ...oldEvent, ts: 2_000 },
    );
    expect(vi.getTimerCount()).toBe(1);
    activeLifecycleGeneration = "post-restart";
    registerAgentRunContext(runId, { ...context, lifecycleGeneration: activeLifecycleGeneration });
    h.agentRunSeq.set(runId, 4);
    h.chatRunState.getOrCreate(runId).buffer = "new retry output";
    await h.emit(
      runId,
      "lifecycle",
      { phase: "end", endedAt: 2_100 },
      {
        ...oldEvent,
        seq: 3,
        ts: 2_100,
      },
    );
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(h.chatRunState.registry.peek(runId)).toBeDefined();
    expect(h.chatRunState.runs.get(runId)?.buffer).toBe("new retry output");
    expect(h.agentRunSeq.get(runId)).toBe(4);
    expect(h.clearAgentRunContext).not.toHaveBeenCalled();
    expect(h.clearTrackedActiveRun).not.toHaveBeenCalled();
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
  });

  const terminalProjectionCases: {
    name: string;
    sessionKey: string;
    data: AgentEventPayload["data"];
    text?: string;
    expected: Record<string, unknown>;
    absent?: string;
  }[] = [
    {
      name: "safe validation diagnostic",
      sessionKey: "session-validation-loop",
      data: {
        aborted: true,
        toolErrorSummary: "edit tool validation failed: edits: must be an array",
      },
      expected: {
        state: "aborted",
        stopReason: "aborted",
        errorMessage: "edit tool validation failed: edits: must be an array",
      },
    },
    {
      name: "unsafe abort diagnostic",
      sessionKey: "session-unsafe-abort",
      data: {
        aborted: true,
        stopReason: "aborted",
        toolErrorSummary: "browser failed\nsecret output",
      },
      expected: { state: "aborted" },
      absent: "errorMessage",
    },
    {
      name: "stalled agent",
      sessionKey: "session-stalled-agent",
      data: {
        aborted: true,
        stopReason: "aborted",
        error: "the agent made no progress, so OpenClaw stopped it",
      },
      expected: { state: "aborted", stopReason: "aborted" },
      absent: "errorMessage",
    },
    {
      name: "timeout without error text",
      sessionKey: "session-idle",
      data: { aborted: true, stopReason: "timeout", timeoutPhase: "idle" },
      expected: { state: "error", stopReason: "timeout", errorKind: "timeout" },
    },
    {
      name: "yielded parent turn",
      sessionKey: "agent:main:main",
      text: "Waiting for registered continuation work.",
      data: { yielded: true, livenessState: "paused", stopReason: "end_turn" },
      expected: { state: "final", stopReason: "end_turn", yielded: true },
    },
    {
      name: "abort overriding stale yield metadata",
      sessionKey: "agent:main:main",
      data: { aborted: true, yielded: true, livenessState: "paused", stopReason: "end_turn" },
      expected: { state: "error", stopReason: "end_turn" },
      absent: "yielded",
    },
  ];
  it.each(terminalProjectionCases)(
    "projects $name on lifecycle end",
    async ({ sessionKey, data, text, expected, absent }) => {
      const h = createHarness({ resolveSessionKeyForRun: () => sessionKey });
      h.register("provider-terminal", sessionKey, "client-terminal");
      if (text) {
        await h.emit("provider-terminal", "assistant", { text });
      }
      await h.emit(
        "provider-terminal",
        "lifecycle",
        { phase: "end", ...data },
        { seq: 2, ts: 1_500 },
      );
      expect(h.chat()).toHaveLength(text ? 2 : 1);
      const terminal = h.chat().filter(([, payload]) => payload.state !== "delta");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]?.[1]).toMatchObject({
        runId: "client-terminal",
        sessionKey,
        seq: 2,
        ...expected,
      });
      if (absent) {
        expect(terminal[0]?.[1]).not.toHaveProperty(absent);
      }
      expect(h.nodeChat()).toHaveLength(text ? 2 : 1);
      expect(h.chatRunState.registry.peek("provider-terminal")).toBeUndefined();
    },
  );

  it.each([
    {
      name: "keeps tool output only for Control UI recipients when verbose is on",
      runId: "run-tool-on",
      toolCallId: "t3",
      verboseLevel: "on",
      partialResult: { content: [{ type: "text", text: "partial" }] },
    },
    {
      name: "keeps tool output when verbose is full",
      runId: "run-tool-full",
      toolCallId: "t4",
      verboseLevel: "full",
      partialResult: undefined,
    },
  ] as const)("$name", async ({ runId, toolCallId, verboseLevel, partialResult }) => {
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });
    const result = { content: [{ type: "text", text: "secret" }] };
    registerAgentRunContext(runId, { sessionKey: "session-1", verboseLevel });
    h.toolEventRecipients.add(runId, "conn-1");
    await h.emit(runId, "tool", {
      phase: "result",
      name: "exec",
      toolCallId,
      result,
      ...(partialResult ? { partialResult } : {}),
    });

    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
    const payload = requireMockArg(h.broadcastToConnIds, 0, 1, "tool output payload") as {
      data?: Record<string, unknown>;
    };
    expect(payload.data?.result).toEqual(result);
    expect(payload.data?.partialResult).toEqual(partialResult);
    const nodePayload = requireMockPayload(h.nodeSendToSession, 0, 2, "node tool output payload");
    const nodeData = requireRecord(nodePayload.data, "node tool output data");
    expect(nodeData.result).toEqual(verboseLevel === "full" ? result : undefined);
    expect(nodeData.partialResult).toBeUndefined();
  });

  it.each([
    { name: "selected agent", agentId: "main", receiver: "main", systemAgent: "main" },
    { name: "configured system agent", agentId: undefined, receiver: "ops", systemAgent: "ops" },
  ])(
    "routes hidden global events to the $name subscriber",
    async ({ agentId, receiver, systemAgent }) => {
      if (!agentId) {
        vi.mocked(getRuntimeConfig).mockReturnValue({
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: systemAgent } },
            entries: { main: {}, ops: {} },
          },
        });
      }
      const h = createHarness();
      for (const id of ["main", "work", "ops"]) {
        h.sessionMessageSubscribers.subscribe(`conn-${id}`, `agent:${id}:global`);
      }
      h.register("run-hidden-global", "global", "client-hidden-global", { agentId });
      registerAgentRunContext("run-hidden-global", {
        sessionKey: "global",
        sessionId: `${receiver}-global`,
        isControlUiVisible: false,
      });
      loadGatewaySessionLifecycleSnapshotMock.mockReturnValue({
        row: { key: "global", kind: "global", updatedAt: 1_000, sessionId: `${receiver}-global` },
      });
      await h.emit("run-hidden-global", "assistant", { text: "hidden global reply" });
      const chatCall = h.targetedChat()[0];
      expect(chatCall?.[2]).toEqual(new Set([`conn-${receiver}`]));
      expect(chatCall?.[1]).toMatchObject({
        sessionKey: "global",
        ...(agentId ? { agentId } : {}),
      });
      expect(chatCall?.[1]).not.toHaveProperty("session");
      await h.emit(
        "run-hidden-global",
        "item",
        { kind: "status", phase: "update", title: "Working" },
        { seq: 2 },
      );
      const agentCall = h.targetedAgent()[0];
      expect(agentCall?.[2]).toEqual(new Set([`conn-${receiver}`]));
      expect(agentCall?.[1]).toMatchObject({
        sessionKey: "global",
        sessionId: `${receiver}-global`,
      });
      expect(agentCall?.[1]).not.toHaveProperty("session");
      expect(agentCall?.[1]).not.toHaveProperty("participants");
      expect(loadGatewaySessionLifecycleSnapshotMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["fallback exhaustion", { fallbackExhaustedFailure: true }, "error"],
    ["native cancellation", { aborted: true, stopReason: "aborted" }, "aborted"],
  ])(
    "finalizes %s immediately and retires the preceding retryable error",
    async (_name, data, state) => {
      vi.useFakeTimers();
      const h = createHarness({
        resolveSessionKeyForRun: () => "session-terminal-error",
      });
      const runId = "run-terminal-final-failure";
      registerAgentRunContext(runId, { sessionKey: "session-terminal-error" });
      await h.emit(runId, "lifecycle", { phase: "error", error: "retryable failure" });
      expect(h.chat()).toHaveLength(0);

      await h.emit(
        runId,
        "lifecycle",
        {
          phase: "error",
          error: "Terminal failure",
          ...data,
        },
        { seq: 2 },
      );

      expect(h.chat()).toHaveLength(1);
      expect(h.chat()[0]?.[1]).toMatchObject({ runId, state });
      expect(h.clearAgentRunContext).toHaveBeenCalledWith(runId);
      expect(h.agentRunSeq.has(runId)).toBe(false);
      expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(15_000);
      expect(h.chat()).toHaveLength(1);
      expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledOnce();
    },
  );

  it("keeps deferred lifecycle-error cleanup across phase-less lifecycle events", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-terminal-error",
      lifecycleErrorRetryGraceMs: 100,
    });
    registerAgentRunContext("run-terminal-late-lifecycle", {
      sessionKey: "session-terminal-error",
    });

    await h.emitMany("run-terminal-late-lifecycle", [
      ["lifecycle", { phase: "start" }],
      ["lifecycle", { phase: "error", error: "request timed out" }],
      ["lifecycle", { msg: "status update" }],
    ]);

    await vi.advanceTimersByTimeAsync(100);

    const finalPayload = h.chat().at(-1)?.[1] as {
      state?: string;
      runId?: string;
      errorMessage?: string;
    };
    expect(finalPayload.state).toBe("error");
    expect(finalPayload.runId).toBe("run-terminal-late-lifecycle");
    expect(finalPayload.errorMessage).toContain("request timed out");
    expect(h.clearAgentRunContext).toHaveBeenCalledWith("run-terminal-late-lifecycle");
    expect(h.agentRunSeq.has("run-terminal-late-lifecycle")).toBe(false);
  });

  it.each(
    (["command", "reply"] as const).flatMap((owner) =>
      [true, false].map((direct) => ({ owner, direct })),
    ),
  )(
    "projects subscribed provider errors through $owner ownership with direct=$direct",
    async ({ owner, direct }) => {
      setRuntimeConfigSnapshot({ messages: { providerErrorDetails: { direct } } });
      const runId = "run-provider-error";
      const h = createHarness();
      const chatTerminals = () =>
        h.chat().filter(([, event]) => ["final", "error", "aborted"].includes(event.state));
      h.register(runId, "session-provider-detail", runId);
      const state: AgentAttemptLifecycleState = {
        lifecycleFinishing: false,
        lifecycleEnded: false,
      };
      const callbacks = createAgentAttemptLifecycleCallbacks(state);
      const command = createAgentCommandLifecycle({
        runId,
        lifecycleGeneration: getAgentEventLifecycleGeneration,
        startedAt: 1,
        state,
      });
      const reply = createAgentLifecycleTerminalBackstop({
        runId,
        getLifecycleGeneration: getAgentEventLifecycleGeneration,
        resolveTerminationFields: () => ({}),
      });
      const onAgentEvent = vi.fn((event) => {
        if (owner === "command") {
          void callbacks.onAgentEvent(event);
        } else {
          reply.note(event);
        }
      });
      const unlisten = subscribeAgentEvents(h.handler);
      const { emit, subscription } = createSubscribedSessionHarness({
        runId,
        onAgentEvent,
        terminalLifecyclePhase: "finishing",
      });
      try {
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            provider: "openai",
            model: "gpt-5.6-luna",
            content: [],
            errorMessage:
              '502 {"error":{"type":"server_error","message":"Upstream unavailable x-api-key: synthetic-provider-credential"}}',
          },
        });
        emit({ type: "agent_end" });
        await unlisten.drain();
        expect(chatTerminals()).toHaveLength(0);
        if (owner === "command") {
          command.emitResultError({ payloads: [], meta: { durationMs: 0 } }, false, {
            metadata: {},
            outcome: buildAgentRunTerminalOutcome({ status: "error", stopReason: "error" }),
          });
        } else {
          reply.capture("error", "Provider failed");
          expect(chatTerminals()).toHaveLength(0);
          reply.emit("error", "Provider failed");
        }
        await unlisten.drain();
        expect(chatTerminals()).toHaveLength(1);
        const payload = chatTerminals()[0]?.[1];
        const runtimeTerminal = h
          .agent()
          .find(([, event]) => event.stream === "lifecycle" && event.data.phase === "error")?.[1];
        expect(runtimeTerminal.data.executionSettled).toBe(true);
        const serialized = JSON.stringify(payload);
        const wire = JSON.parse(serialized);
        expect(Value.Check(ChatEventSchema, wire)).toBe(true);
        expect(h.nodeChat().at(-1)?.[2]).toEqual(payload);
        expect(wire.errorDetail).toEqual({
          provider: "openai",
          model: "gpt-5.6-luna",
          failoverReason: "server_error",
          providerRuntimeFailureKind: "timeout",
          providerErrorType: "server_error",
          httpStatus: 502,
          ...(direct ? { providerErrorMessagePreview: "Upstream unavailable x-api-key: ***" } : {}),
        });
        const callbackTerminal = onAgentEvent.mock.calls.find(
          ([event]) => event.stream === "lifecycle" && event.data.error,
        )?.[0];
        expect(callbackTerminal.data.errorObservation).toMatchObject({
          provider: "openai",
          model: "gpt-5.6-luna",
          httpStatus: 502,
          providerErrorMessagePreview: "Upstream unavailable x-api-key: ***",
        });
        expect(runtimeTerminal.data.errorObservation).toEqual(wire.errorDetail);
        if (!direct) {
          expect(JSON.stringify([wire, runtimeTerminal])).not.toContain("Upstream unavailable");
        }
        expect(serialized).not.toContain("synthetic-provider-credential");
        expect(JSON.stringify(callbackTerminal.data.errorObservation)).not.toContain("rawError");
      } finally {
        clearRuntimeConfigSnapshot();
        subscription.unsubscribe();
        await unlisten();
        await h.handler.dispose();
      }
    },
  );

  it("bounds the chat error allowlist and omits invalid or log-only facts", async () => {
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-bounded-error",
      lifecycleErrorRetryGraceMs: 0,
    });
    try {
      await h.emit("run-bounded-error", "lifecycle", {
        phase: "error",
        error: "Request failed",
        errorObservation: {
          provider: "p".repeat(301),
          model: "m".repeat(301),
          failoverReason: "f".repeat(301),
          providerRuntimeFailureKind: "k".repeat(301),
          providerErrorType: "t".repeat(301),
          providerErrorMessagePreview: `${"x".repeat(299)}🚀tail`,
          httpStatus: "invalid",
          rawErrorPreview: "log-only",
          rawErrorHash: "log-only",
          errorBody: "log-only",
          unexpected: "log-only",
        },
      });
      const serialized = JSON.stringify(h.chat().at(-1)?.[1]);
      const payload = JSON.parse(serialized);
      expect(serialized).not.toContain("log-only");
      expect(payload.errorDetail).toEqual({
        provider: "p".repeat(300),
        model: "m".repeat(300),
        failoverReason: "f".repeat(300),
        providerRuntimeFailureKind: "k".repeat(300),
        providerErrorType: "t".repeat(300),
        providerErrorMessagePreview: "x".repeat(299),
      });
      expect(Value.Check(ChatEventSchema, payload)).toBe(true);
    } finally {
      await h.handler.dispose();
    }
  });

  it.each([
    { stopReason: "aborted", delegated: false },
    { stopReason: "timeout", delegated: true },
  ])(
    "keeps one chat terminal owner for an unlinked $stopReason event",
    async ({ stopReason, delegated }) => {
      const runId = "unlinked-terminal";
      const sessionKey = "agent:main:unlinked-terminal";
      const delegateChatError = vi.fn(() => true);
      const h = createHarness({ delegateChatError, resolveSessionKeyForRun: () => sessionKey });
      onTestFinished(() => h.handler.dispose());
      registerAgentRunContext(runId, { sessionKey });
      await h.emit(runId, "lifecycle", {
        phase: "error",
        aborted: true,
        stopReason,
        executionSettled: true,
      });
      expect(h.chat().map(([, payload]) => payload.state)).toEqual(delegated ? [] : ["aborted"]);
      expect(delegateChatError).toHaveBeenCalledTimes(delegated ? 1 : 0);
    },
  );

  it("publishes the settled rewrite without the original error preview", async () => {
    const runId = "plugin-rewrite";
    const sessionKey = "agent:main:rewrite";
    const notice = createDeferred<string>();
    const h = createHarness({
      lifecycleErrorRetryGraceMs: 0,
      delegateChatError: () => notice.promise,
    });
    onTestFinished(() => h.handler.dispose());
    h.register(runId, sessionKey, runId);
    await h.emit(runId, "lifecycle", {
      phase: "error",
      error: "Fixture private error",
      errorObservation: {
        provider: "openai",
        failoverReason: "server_error",
        providerErrorMessagePreview: "Fixture private error",
      },
    });
    const errors = () => h.chat().filter(([, payload]) => payload.state === "error");
    expect(errors()).toHaveLength(0);
    const title = "Please try this request again later.";
    notice.resolve(title);
    await expect.poll(errors).toEqual([
      expect.arrayContaining([
        "chat",
        expect.objectContaining({
          runId,
          state: "error",
          errorMessage: title,
          errorDetail: { provider: "openai", failoverReason: "server_error" },
        }),
      ]),
    ]);
    expect(JSON.stringify(errors())).not.toContain("Fixture private error");
  });

  it.each([false, true])(
    "projects active chat.send errors only with a chat link (linked=%s)",
    async (linked) => {
      vi.useFakeTimers();
      const runId = "run-chat-send";
      const sessionKey = "session-chat-send";
      const h = createHarness({
        resolveSessionKeyForRun: () => sessionKey,
        lifecycleErrorRetryGraceMs: 100,
        delegateChatError: (id) => id === runId,
      });
      if (linked) {
        h.register(runId, sessionKey, runId);
      }
      registerAgentRunContext(runId, { sessionKey });
      if (!linked) {
        await h.emit(runId, "assistant", { text: "partial" });
      }
      await h.emit(
        runId,
        "lifecycle",
        { phase: "error", error: "chat.send failed" },
        { seq: linked ? 1 : 2 },
      );
      await vi.advanceTimersByTimeAsync(100);
      const errors = h.chat().filter(([, payload]) => payload.state === "error");
      expect(errors).toHaveLength(linked ? 1 : 0);
      if (linked) {
        expectPayloadFields(errors[0]?.[1], {
          runId,
          sessionKey,
          state: "error",
          errorMessage: "chat.send failed",
        });
        expect(errors[0]?.[1]).not.toHaveProperty("message");
        expect(h.chatRunState.registry.peek(runId)).toBeUndefined();
      }
      expect(h.clearAgentRunContext).toHaveBeenCalledWith(runId);
      expect(h.agentRunSeq.has(runId)).toBe(false);
    },
  );

  it("publishes the selected saved partial with its terminal error and retains the backstop diagnostic", async () => {
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-saved-error",
    });
    const runId = "run-saved-error";
    h.register(runId, "session-saved-error", runId);
    registerAgentRunContext(runId, { sessionKey: "session-saved-error" });
    await h.emit(runId, "assistant", { itemId: "earlier", text: "Earlier candidate" });
    await h.emit(runId, "assistant", { itemId: "later", text: "Saved partial" });
    await h.emit(runId, "assistant", {
      text: "Saved partial",
      itemId: "saved-partial",
      replace: true,
      replaceable: true,
    });
    await h.emit(runId, "lifecycle", {
      phase: "finishing",
      error: "client closed",
      assistantTranscriptIdempotencyKey: "saved-partial",
    });
    expect(h.chat().filter(([, payload]) => payload.state === "error")).toHaveLength(0);
    await h.emit(runId, "lifecycle", {
      phase: "error",
      executionSettled: true,
      error: "client closed",
      assistantTranscriptIdempotencyKey: "saved-partial",
    });
    const errors = h.chat().filter(([, payload]) => payload.state === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[1]).toMatchObject({
      errorMessage: "client closed",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Saved partial" }],
        __openclaw: { runId, idempotencyKey: "saved-partial" },
      },
    });
  });

  it("drains reply-dispatch text once across global after its source is released", async () => {
    const sessionKey = "global";

    vi.useFakeTimers();
    const runId = "run-reply-dispatch-drain";
    const harness = createHarness({ resolveSessionKeyForRun: () => sessionKey });
    const entered = createDeferred();
    const pairing = createDeferred();
    let delayed = false;
    const runtime = createGatewayNodeSessionRuntime({
      captureNodeSessionRead: () => () => true,
      broadcast: vi.fn(),
      resolveCurrentPairingState: async () => {
        if (delayed) {
          entered.resolve();
          await pairing.promise;
        }
        return { identity: "identity-a", generation: "generation-a" };
      },
      isPairingStateCurrent: (_nodeId, expected) => expected.generation === "generation-a",
      sessionEventSubscribers: harness.sessionEventSubscribers,
      sessionMessageSubscribers: harness.sessionMessageSubscribers,
    });
    const frames: string[] = [];
    registerNodeSession(runtime.nodeRegistry, makeClient("conn-node", "node-a", frames), {
      pairingGeneration: "generation-a",
    });
    runtime.nodeSubscribe("node-a", sessionKey, "conn-node");
    runtime.nodeSubscribe("node-a", "agent:main:global", "conn-node");
    const sends: Promise<void>[] = [];
    harness.nodeSendToSession.mockImplementation(
      (key: string, event: string, payload: unknown, opts?: GatewayBroadcastOpts) => {
        sends.push(runtime.nodeSendToSession(key, event, payload, opts));
      },
    );
    const claimId = claimOwnedRun(runId, { sessionKey, agentId: "main" });
    const stop = subscribeAgentEvents(harness.handler);
    try {
      emitAgentEventForOwner(
        { runId, stream: "assistant", data: { text: "one", delta: "one" } },
        claimId,
      );
      await stop.drain();
      await Promise.all(sends);
      delayed = true;
      emitAgentEventForOwner(
        { runId, stream: "assistant", data: { text: "one two", delta: " two" } },
        claimId,
      );
      emitAgentEventForOwner(
        {
          runId,
          stream: "lifecycle",
          data: { phase: "end", completionSource: "reply-dispatch" },
        },
        claimId,
      );
      await entered.promise;
      releaseAgentRunContext(runId, claimId);
      broadcastChatFinal({
        terminalEntry: undefined,
        context: harness,
        runId,
        sessionKey,
        message: { role: "assistant", content: [{ type: "text", text: "one two" }] },
      });
      harness.chatRunState.clearRun(runId);
      pairing.resolve();
      await stop.drain();
      await Promise.all(sends);

      const events = frames.map((frame) => JSON.parse(frame));
      expect(
        events
          .filter((frame) => frame.event === "agent" && frame.payload.stream === "assistant")
          .map((frame) => frame.payload.data),
      ).toEqual([{ text: "one", delta: "one" }, { delta: " two" }]);
      expect(events.at(-1)?.payload).toMatchObject({
        state: "final",
        message: { content: [{ text: "one two" }] },
      });
    } finally {
      await stop();
      releaseAgentRunContext(runId, claimId);
      await harness.handler.dispose();
    }
  });

  it("preserves the owner claim in terminal persistence", async () => {
    const runId = "run-terminal-metadata";
    const sessionKey = "session-terminal-metadata";
    const claimId = expectDefined(
      claimAgentRunContext(runId, { sessionKey }, { exclusive: true, trackOwner: true }),
      "terminal owner claim",
    );
    const h = createHarness({ resolveSessionKeyForRun: () => sessionKey });
    let event: Parameters<typeof h.handler>[0] | undefined;
    const stop = onAgentRuntimeEvent((received) => {
      event = received;
    });
    emitAgentEventForOwner({ runId, stream: "lifecycle", data: { phase: "end" } }, claimId);
    stop();
    await h.handler(expectDefined(event, "terminal runtime event"));
    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ event: expect.objectContaining({ contextClaimId: claimId }) }),
    );
    releaseAgentRunContext(runId, claimId);
  });

  it.each([
    ["assistant", { text: "owned reply", delta: "owned reply", phase: "commentary" }],
    ["lifecycle", { phase: "end" }],
  ] as const)(
    "routes owner-scoped %s events after their run context disappears",
    async (stream, data) => {
      const hidden = stream !== "lifecycle";
      const config = {
        agents: { ownership: "explicit" as const, entries: { main: {}, work: {} } },
      };
      vi.mocked(getRuntimeConfig).mockReturnValue(config);
      const runId = `run-owned-${stream}`;
      const resolveSessionKeyForRun = vi.fn(
        (_runId: string, options?: { agentId?: string }) =>
          `agent:${options?.agentId ?? resolveDefaultAgentId(config)}:shared`,
      );
      const h = createHarness({ resolveSessionKeyForRun });
      h.sessionMessageSubscribers.subscribe("conn-main", "agent:main:shared");
      h.sessionMessageSubscribers.subscribe("conn-work", "agent:work:shared");
      h.sessionEventSubscribers.subscribe("conn-session");

      if (hidden) {
        registerAgentRunContext(runId, {
          agentId: "work",
          sessionKey: "agent:work:shared",
          isControlUiVisible: false,
        });
      }
      let event: Parameters<typeof h.handler>[0] | undefined;
      const unsubscribe = onAgentRuntimeEvent((received) => {
        event = received;
      });
      emitRuntimeAgentEvent({ runId, stream, data, agentId: "work" });
      unsubscribe();
      if (hidden) {
        clearRegisteredAgentRunContext(runId);
      }
      const received = expectDefined(event, "owner-scoped runtime event");
      expect(received.sessionKey).toBeUndefined();

      await h.handler(received);

      if (hidden) {
        expect(h.broadcast).not.toHaveBeenCalled();
        expect(h.nodeSendToSession).not.toHaveBeenCalled();
        const delivered = h.broadcastToConnIds.mock.calls.filter(
          ([eventName]) => eventName === "agent" || eventName === "chat",
        );
        expect(delivered.length).toBeGreaterThan(0);
        for (const [, payload, recipients] of delivered) {
          expect(payload).toEqual(
            expect.objectContaining({ agentId: "work", sessionKey: "agent:work:shared" }),
          );
          expect(recipients).toEqual(new Set(["conn-work"]));
        }
        return;
      }

      expect(h.chat()).toEqual([
        [
          "chat",
          expect.objectContaining({
            agentId: "work",
            runId,
            sessionKey: "agent:work:shared",
            state: "final",
          }),
          expect.objectContaining({ sessionKeys: ["agent:work:shared"] }),
        ],
      ]);
      expect(h.nodeSendToSession.mock.calls.map(([sessionKey]) => sessionKey)).toEqual([
        "agent:work:shared",
        "agent:work:shared",
      ]);
      expect(h.clearAgentRunContext).toHaveBeenCalledWith(runId);
      expect(h.agentRunSeq.has(runId)).toBe(false);
      expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith({
        agentId: "work",
        event: expect.objectContaining({
          data,
          lifecycleGeneration: received.lifecycleGeneration,
          runId,
        }),
        sessionKey: "agent:work:shared",
      });
      await waitForFast(() => {
        expect(h.broadcastToConnIds).toHaveBeenCalledWith(
          "sessions.changed",
          expect.objectContaining({
            agentId: "work",
            phase: "end",
            runId,
            sessionKey: "agent:work:shared",
          }),
          new Set(["conn-session"]),
          { dropIfSlow: false, sessionEventSubscriptionKeys: ["agent:work:shared"] },
        );
      });
    },
  );

  it.each([
    { stream: "assistant", controlUiVisible: true },
    { stream: "item", controlUiVisible: false },
  ] as const)(
    "drops queued $stream progress after release without dropping another run's updates (visible: $controlUiVisible)",
    async ({ stream, controlUiVisible }) => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const h = createHarness();
      const delivery = controlUiVisible ? h.broadcast : h.broadcastToConnIds;
      const claim = (runId: string) =>
        claimOwnedRun(runId, {
          sessionKey: `session-${runId}`,
          isControlUiVisible: controlUiVisible,
        });
      const retiredRunId = "run-preview-retired";
      const activeRunId = "run-preview-active";
      const retiredClaim = claim(retiredRunId);
      const activeClaim = claim(activeRunId);
      if (!controlUiVisible) {
        h.sessionMessageSubscribers.subscribe("conn-retired", `session-${retiredRunId}`);
        h.sessionMessageSubscribers.subscribe("conn-active", `session-${activeRunId}`);
      }
      const stop = subscribeAgentEvents(h.handler);

      try {
        for (const [runId, claimId] of [
          [retiredRunId, retiredClaim],
          [activeRunId, activeClaim],
        ] as const) {
          for (const [text, delta] of [
            ["First", "First"],
            ["First queued", " queued"],
          ] as const) {
            emitAgentEventForOwner(
              {
                runId,
                stream,
                data: stream === "item" ? answerCandidate("answer-1", text) : { text, delta },
              },
              claimId,
            );
          }
        }
        await stop.drain();
        expect(agentBroadcastCalls(delivery)).toHaveLength(2);
        expect(loadGatewaySessionLifecycleSnapshotMock).not.toHaveBeenCalled();

        releaseAgentRunContext(retiredRunId, retiredClaim);
        vi.advanceTimersByTime(75);

        const delivered = agentBroadcastCalls(delivery).map(
          ([, payload]) => payload as AgentEventPayload,
        );
        const expected = [
          [retiredRunId, "First"],
          [activeRunId, "First"],
          [activeRunId, "First queued"],
        ];
        expect(
          delivered.map(({ runId, data }) => [
            runId,
            stream === "item" ? data.progressText : data.text,
          ]),
        ).toEqual(expected);
        expect(loadGatewaySessionLifecycleSnapshotMock).not.toHaveBeenCalled();
        if (controlUiVisible) {
          expect(h.nodeAgent().map((call) => call[2])).toEqual(delivered);
        } else {
          expect(h.nodeSendToSession).not.toHaveBeenCalled();
        }
        if (stream === "assistant") {
          const chat = chatBroadcastCalls(delivery).map(([, payload]) => payload);
          expect(chat.map((payload) => [payload.runId, payload.message.content[0].text])).toEqual(
            expected,
          );
          expect(chat.map((payload) => payload.deltaText)).toEqual(["First", "First", " queued"]);
          if (controlUiVisible) {
            expect(h.nodeChat().map((call) => call[2])).toEqual(chat);
          }
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await stop();
        releaseAgentRunContext(retiredRunId, retiredClaim);
        releaseAgentRunContext(activeRunId, activeClaim);
        await h.handler.dispose();
        h.chatRunState.clear();
      }
    },
  );

  it("starts fresh chat text when a new owner reuses a source run id with a queued tail", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const h = createHarness();
    const runId = "run-owner-reuse";
    const claim = () =>
      claimOwnedRun(runId, { sessionKey: "session-reuse", isControlUiVisible: false });
    const firstClaim = claim();
    let currentClaim = firstClaim;
    h.sessionMessageSubscribers.subscribe("conn-selected", "session-reuse");
    const stop = subscribeAgentEvents(h.handler);
    const emitText = (text: string, delta: string) =>
      emitAgentEventForOwner({ runId, stream: "assistant", data: { text, delta } }, currentClaim);

    try {
      emitText("First", "First");
      emitText("First queued", " queued");
      await stop.drain();
      expect(h.targetedDeltas()).toEqual(["First"]);

      releaseAgentRunContext(runId, firstClaim);
      currentClaim = claim();
      emitText("Fresh", "Fresh");
      await stop.drain();
      vi.advanceTimersByTime(75);

      expect(h.targetedChat().map(([, payload]) => payload.message.content[0].text)).toEqual([
        "First",
        "Fresh",
      ]);
      emitAgentEventForOwner({ runId, stream: "lifecycle", data: { phase: "end" } }, currentClaim);
      await stop.drain();
      expect(h.targetedChat().at(-1)?.[1]).toMatchObject({
        runId,
        state: "final",
        message: { content: [{ type: "text", text: "Fresh" }] },
      });
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(h.nodeSendToSession).not.toHaveBeenCalled();
      for (const call of h.broadcastToConnIds.mock.calls) {
        expect(call[2]).toEqual(new Set(["conn-selected"]));
      }
      const completedCalls = h.broadcastToConnIds.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.broadcastToConnIds).toHaveBeenCalledTimes(completedCalls);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await stop();
      releaseAgentRunContext(runId, firstClaim);
      releaseAgentRunContext(runId, currentClaim);
      await h.handler.dispose();
      h.chatRunState.clear();
    }
  });

  it.each(["session change", "subscriber removal", "subscriber replacement"] as const)(
    "keeps queued hidden previews isolated across %s",
    async (change) => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const h = createHarness();
      const runId = "run-hidden-audience";
      const claimId = claimOwnedRun(runId, { sessionKey: "session-A", isControlUiVisible: false });
      h.sessionMessageSubscribers.subscribe("conn-A", "session-A");
      h.sessionMessageSubscribers.subscribe("conn-B", "session-B");
      const stop = subscribeAgentEvents(h.handler);
      const preview = (text: string) =>
        emitAgentEventForOwner(
          { runId, stream: "item", data: answerCandidate("answer-1", text) },
          claimId,
        );

      try {
        preview("Old visible");
        preview("Old queued");
        await stop.drain();
        expect(h.targetedAgent()).toHaveLength(1);

        if (change === "session change") {
          registerAgentRunContext(runId, { sessionKey: "session-B" }, claimId);
        } else if (change === "subscriber removal") {
          h.sessionMessageSubscribers.unsubscribe("conn-A", "session-A");
          vi.advanceTimersByTime(75);
          expect(h.targetedAgent()).toHaveLength(1);
          h.sessionMessageSubscribers.subscribe("conn-replacement", "session-A");
        } else {
          h.sessionMessageSubscribers.unsubscribe("conn-A", "session-A");
          h.sessionMessageSubscribers.subscribe("conn-replacement", "session-A");
          vi.advanceTimersByTime(75);
        }
        preview("New visible");
        await stop.drain();
        vi.advanceTimersByTime(75);

        expect(
          h.targetedAgent().map(([, event, recipients]) => {
            const payload = event as AgentEventPayload;
            return [payload.sessionKey, payload.data.progressText, recipients];
          }),
        ).toEqual([
          ["session-A", "Old visible", new Set(["conn-A"])],
          ...(change === "session change"
            ? [
                ["session-A", "Old queued", new Set(["conn-A"])],
                ["session-B", "New visible", new Set(["conn-B"])],
              ]
            : [
                ...(change === "subscriber replacement"
                  ? [["session-A", "Old queued", new Set(["conn-replacement"])]]
                  : []),
                ["session-A", "New visible", new Set(["conn-replacement"])],
              ]),
        ]);
        expect(h.broadcast).not.toHaveBeenCalled();
        expect(h.nodeSendToSession).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await stop();
        releaseAgentRunContext(runId, claimId);
        await h.handler.dispose();
        h.chatRunState.clear();
      }
    },
  );

  it("shows only the permission notice from an internal plugin turn in chat", async () => {
    const h = createHarness();
    const sessionKey = "agent:main:shipping";
    const runId = "plugin-check";
    registerAgentRunContext(runId, {
      sessionKey,
      ...internalTurnRunProjection({
        kind: "internal_system",
        sourceTool: "plugin",
        internalPluginId: "fixture",
      }),
    });
    h.sessionMessageSubscribers.subscribe("conn-selected", sessionKey);
    const permissionMissing = {
      nodeId: "paired-node",
      command: "screen.capture",
      capabilities: ["screenRecording"],
      state: "denied",
    };
    await h.emitMany(runId, [
      ["notice", { phase: "warning", message: "Background check" }],
      ["notice", { phase: "warning", kind: "permission_missing", permissionMissing }],
      ["assistant", { text: "Checked." }],
    ]);
    await h.handler.dispose();
    expect(h.agent().map(([, event]) => event)).toMatchObject([
      { sessionKey, stream: "notice", data: { permissionMissing } },
    ]);
    expect(h.chat()).toHaveLength(0);
    expect(h.broadcastToConnIds).not.toHaveBeenCalled();
  });

  it("does not project maintenance child events onto its selected parent session", async () => {
    const runId = "run-maintenance-child";
    const sessionKey = "session-maintenance-parent";
    const settleTrackedTerminal = vi.fn();
    const h = createHarness({ resolveSessionKeyForRun: () => sessionKey, settleTrackedTerminal });
    h.sessionMessageSubscribers.subscribe("conn-selected", sessionKey);
    registerAgentRunContext(runId, {
      isControlUiVisible: false,
      projectSessionActive: false,
      projectSessionLifecycle: false,
      projectSessionMessages: false,
      sessionId: "session-parent",
      sessionKey,
    });
    const stop = subscribeAgentEvents(h.handler);
    for (const [stream, data] of [
      ["lifecycle", { phase: "start", startedAt: 1_000 }],
      ["assistant", { text: "Internal review output", delta: "Internal review output" }],
      ["tool", { phase: "start", name: "skill_workshop", toolCallId: "review-tool" }],
      ["item", { phase: "update", kind: "status", title: "Reviewing" }],
      ["lifecycle", { phase: "end", endedAt: 2_000 }],
    ] as const) {
      emitRuntimeAgentEvent({ runId, stream, data });
    }
    await stop();
    await h.handler.dispose();
    expect(h.chat()).toHaveLength(0);
    expect(h.agent()).toHaveLength(0);
    expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    expect(h.nodeSendToSession).not.toHaveBeenCalled();
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
    expect(settleTrackedTerminal).toHaveBeenCalledWith({ runId, clientRunId: runId, sessionKey });
  });

  it("sends non-control-UI-visible live chat only to exact session message subscribers", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      resolveSessionKeyForRun: () => "session-hidden",
      lifecycleErrorRetryGraceMs: 1,
    });
    h.sessionMessageSubscribers.subscribe("conn-selected", "session-hidden");
    h.sessionMessageSubscribers.subscribe("conn-other", "session-other");
    registerAgentRunContext("run-hidden", {
      sessionKey: "session-hidden",
      isControlUiVisible: false,
      verboseLevel: "off",
    });

    await h.emit("run-hidden", "assistant", {
      text: "visible only to the selected session",
    });
    await h.end("run-hidden", 2);

    expect(h.chat()).toHaveLength(0);
    expect(h.nodeSendToSession).not.toHaveBeenCalled();
    const chatCalls = h.broadcastToConnIds.mock.calls.filter(([event]) => event === "chat");
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[0]?.[2]).toEqual(new Set(["conn-selected"]));
    expectPayloadFields(chatCalls[0]?.[1], {
      runId: "run-hidden",
      sessionKey: "session-hidden",
      state: "delta",
    });
    expectPayloadFields(chatCalls[1]?.[1], {
      runId: "run-hidden",
      sessionKey: "session-hidden",
      state: "final",
    });
    expect(chatCalls[1]?.[2]).toEqual(new Set(["conn-selected"]));

    const streams = ["tool", "thinking", "approval"] as const;
    const streamCallStart = h.broadcastToConnIds.mock.calls.length;
    for (const [index, stream] of streams.entries()) {
      await h.handler({
        runId: "run-hidden",
        seq: index + 3,
        stream,
        ts: Date.now(),
        data: { phase: "start", delta: "Inspecting", name: "read" },
      });
    }
    expect(
      h.broadcastToConnIds.mock.calls
        .slice(streamCallStart)
        .map(([event, payload, recipients]) => [
          event,
          requireRecord(payload, "event").stream,
          recipients,
        ]),
    ).toEqual(streams.map((stream) => ["agent", stream, new Set(["conn-selected"])]));

    h.broadcastToConnIds.mockClear();
    const claimId = claimAgentRunContext(
      "revoked",
      { isControlUiVisible: false, sessionKey: "session-hidden" },
      { exclusive: true, trackOwner: true },
    )!;
    const stop = subscribeAgentEvents(h.handler);
    emitAgentEventForOwner(
      { runId: "revoked", stream: "lifecycle", data: { phase: "error", error: "retry" } },
      claimId,
    );
    await stop();
    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
    const persisted = persistGatewaySessionLifecycleEventMock.mock.calls.length;
    releaseAgentRunContext("revoked", claimId);
    vi.advanceTimersByTime(1);
    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledTimes(persisted);
  });

  it.each([false, true])(
    "mirrors hidden commentary only while active (aborted=%s)",
    async (aborted) => {
      const h = createHarness({ now: 1_000, resolveSessionKeyForRun: () => "session-hidden" });
      const runId = "run-hidden-commentary";
      const commentary = "I will inspect the files first.";
      const untagged = "Untagged text frame must not mirror.";
      h.sessionMessageSubscribers.subscribe("conn-selected", "session-hidden");
      h.sessionMessageSubscribers.subscribe("conn-other", "session-other");
      registerAgentRunContext(runId, {
        sessionKey: "session-hidden",
        isControlUiVisible: false,
        verboseLevel: "off",
      });
      if (aborted) {
        h.chatRunState.getOrCreate(runId).abortMarker = createChatAbortMarker(1_000);
        await h.emit(runId, "assistant", {
          text: commentary,
          delta: commentary,
          phase: "commentary",
        });
      } else {
        await h.emitMany(runId, [
          ["assistant", { text: commentary, delta: commentary, phase: "commentary" }],
          ["assistant", { text: untagged, delta: untagged }],
          ["assistant", { delta: "Untagged delta-only stream must not mirror." }],
          ["assistant", { text: "Terminal echo without delta" }],
          ["assistant", { text: "Final answer", delta: "Final answer", phase: "final_answer" }],
          ["assistant", { delta: "Streaming commentary delta.", phase: "commentary" }],
        ]);
      }
      expect(h.chat()).toHaveLength(0);
      expect(h.agent()).toHaveLength(0);
      expect(h.nodeSendToSession).not.toHaveBeenCalled();
      if (aborted) {
        expect(h.broadcastToConnIds).not.toHaveBeenCalled();
        h.nowSpy?.mockRestore();
        return;
      }
      const agentCalls = h.targetedAgent();
      expect(agentCalls).toHaveLength(2);
      for (const [, payload, recipients] of agentCalls) {
        expect(recipients).toEqual(new Set(["conn-selected"]));
        expectPayloadFields(payload, { runId, sessionKey: "session-hidden", stream: "assistant" });
      }
      expectPayloadDataFields(agentCalls[0]?.[1], {
        text: commentary,
        delta: commentary,
        phase: "commentary",
      });
      expectPayloadDataFields(agentCalls[1]?.[1], {
        delta: "Streaming commentary delta.",
        phase: "commentary",
      });
      const chatCalls = h.targetedChat();
      expect(chatCalls).toHaveLength(1);
      expect(chatCalls[0]?.[2]).toEqual(new Set(["conn-selected"]));
      expectPayloadFields(chatCalls[0]?.[1], {
        runId,
        sessionKey: "session-hidden",
        state: "delta",
      });
      h.nowSpy?.mockRestore();
    },
  );

  describe("agent model roster publications", () => {
    type ModelObservation = { provider: string | null; model: string | null };
    const PRIMARY_MODEL: ModelObservation = { provider: "provider", model: "primary" };
    function createModelHarness() {
      const runId = "run-model";
      registerAgentRunContext(runId, {
        agentId: "main",
        sessionKey: "session-1",
        sessionId: "original",
        projectSessionActive: true,
      });
      const owner = getAgentRunContext(runId)!;
      const h = createHarness({
        resolveSessionKeyForRun: () => owner.sessionKey,
        resolveSessionActiveRunState: () => ({ active: true, runIds: [runId] }),
      });
      const broadcast = vi.fn<AgentEventHandlerOptions["broadcast"]>();
      const broadcastToConnIds = vi.fn<AgentEventHandlerOptions["broadcastToConnIds"]>();
      const persist = vi
        .fn<NonNullable<AgentEventHandlerOptions["persistGatewaySessionLifecycleEventForEvent"]>>()
        .mockResolvedValue(undefined);
      h.broadcast.mockImplementation(broadcast);
      h.broadcastToConnIds.mockImplementation(broadcastToConnIds);
      h.nodeHasSessionSubscribers.mockReturnValue(false);
      persistGatewaySessionLifecycleEventMock.mockImplementation(persist);
      loadGatewaySessionLifecycleSnapshotMock.mockImplementation((key) => ({
        row: {
          key,
          sessionId: owner.sessionId,
          kind: "direct",
          updatedAt: 1,
          status: "running",
          modelProvider: "selected",
          model: "configured",
          activeModelProvider: owner.activeModel?.provider,
          activeModel: owner.activeModel?.model,
        },
      }));
      onTestFinished(subscribeAgentEvents(h.handler));
      return {
        runId,
        broadcast,
        broadcastToConnIds,
        persist,
        sessionEventSubscribers: h.sessionEventSubscribers,
        changes: () =>
          broadcastToConnIds.mock.calls
            .filter(([event]) => event === "sessions.changed")
            .map(([, payload]) => payload),
        observe: (candidate: ModelObservation = PRIMARY_MODEL, sessionKey?: string) =>
          emitAgentEventForRunContext(
            { runId, sessionKey, stream: "lifecycle", data: { phase: "model", ...candidate } },
            owner,
          ),
      };
    }

    beforeEach(() => {
      resetAgentEventsForTest();
      logErrorMock.mockReset();
    });
    afterEach(() => resetAgentEventsForTest());

    it("publishes candidate changes and clearing without persisting session selection", () => {
      const { runId, broadcast, changes, observe, persist, sessionEventSubscribers } =
        createModelHarness();
      sessionEventSubscribers.subscribe("conn-model");
      const candidates: ModelObservation[] = [
        PRIMARY_MODEL,
        { provider: "other-provider", model: "primary" },
        { provider: "other-provider", model: "fallback" },
        { provider: null, model: null },
      ];
      for (const candidate of candidates) {
        observe(candidate);
        observe(candidate);
      }
      expect(broadcast.mock.calls.filter(([event]) => event === "agent")).toHaveLength(8);
      expect(changes()).toHaveLength(4);
      for (const [index, { provider, model }] of candidates.entries()) {
        expect(changes()[index]).toMatchObject({
          phase: "model",
          modelProvider: "selected",
          model: "configured",
          activeModelProvider: provider,
          activeModel: model,
          hasActiveRun: true,
          activeRunIds: [runId],
          session: { activeModelProvider: provider, activeModel: model },
        });
        expect(changes()[index]).not.toHaveProperty("catalogChanged");
      }
      expect(persist).not.toHaveBeenCalled();
    });

    it("publishes unchanged candidates after visibility, receiver, or target changes", () => {
      const sessionKey = "session-2";

      const { runId, changes, observe, sessionEventSubscribers } = createModelHarness();
      observe();
      registerAgentRunContext(runId, { isControlUiVisible: false });
      sessionEventSubscribers.subscribe("conn-model");
      observe();
      expect(changes()).toHaveLength(0);
      registerAgentRunContext(runId, { isControlUiVisible: true });
      observe();
      observe();
      expect(changes()).toHaveLength(1);
      registerAgentRunContext(runId, { sessionId: "replacement" });
      observe();
      observe();
      expect(changes()).toHaveLength(2);
      expect(changes()[1]).toMatchObject({ session: { sessionId: "replacement" } });
      observe(PRIMARY_MODEL, sessionKey);
      observe(PRIMARY_MODEL, sessionKey);
      expect(changes()).toHaveLength(3);
      expect(changes()[2]).toMatchObject({
        sessionKey,
        session: { key: sessionKey, activeModel: "primary" },
      });
    });

    it("remembers the committed model after deferred row preparation", async () => {
      const { changes, observe, sessionEventSubscribers } = createModelHarness();
      sessionEventSubscribers.subscribe("conn-model");
      observe();
      const ready = createDeferred();
      const preparation = vi
        .spyOn(sessionEventRows, "withPreparedSessionEventRow")
        .mockImplementationOnce(async (_projection, _key, _agentId, publish) => {
          await ready.promise;
          publish();
        });
      onTestFinished(() => preparation.mockRestore());
      const fallback = { provider: "provider", model: "fallback" };
      observe(fallback);
      const pending = preparation.mock.results[0]?.value;
      observe();
      ready.resolve();
      await pending;
      expect(changes()).toHaveLength(1);
      expect(changes()[0]).toMatchObject({ session: { activeModel: "primary" } });
      observe(fallback);
      observe(fallback);
      expect(changes()).toHaveLength(2);
      expect(changes()[1]).toMatchObject({ session: { activeModel: "fallback" } });
    });

    it("retries an unchanged incognito model when the first snapshot had no row", () => {
      const { changes, observe, sessionEventSubscribers } = createModelHarness();
      const sessionKey = "agent:main:dashboard:incognito-model";
      sessionEventSubscribers.subscribe("conn-model");
      loadGatewaySessionLifecycleSnapshotMock.mockReturnValueOnce({ row: null });
      observe(PRIMARY_MODEL, sessionKey);
      expect(changes()).toHaveLength(0);
      observe(PRIMARY_MODEL, sessionKey);
      observe(PRIMARY_MODEL, sessionKey);
      expect(changes()).toHaveLength(1);
      expect(changes()[0]).toMatchObject({ session: { key: sessionKey, activeModel: "primary" } });
    });

    it("withholds a rowless model change for an alias of a private session", () => {
      setRuntimeConfigSnapshot({
        agents: { entries: { main: {} } },
        session: { mainKey: "dashboard:incognito-model" },
      });
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const { changes, observe, sessionEventSubscribers } = createModelHarness();
      sessionEventSubscribers.subscribe("conn-model");
      loadGatewaySessionLifecycleSnapshotMock.mockReturnValueOnce({ row: null });
      observe(PRIMARY_MODEL, "agent:main:main");
      expect(changes()).toHaveLength(0);
      expect(logErrorMock).not.toHaveBeenCalled();
      observe(PRIMARY_MODEL, "agent:main:main");
      expect(changes()).toHaveLength(1);
    });

    it("retries an unchanged model snapshot after publication fails", async () => {
      const { broadcastToConnIds, changes, observe, sessionEventSubscribers } =
        createModelHarness();
      sessionEventSubscribers.subscribe("conn-model");
      broadcastToConnIds.mockImplementationOnce(() => {
        throw new Error("publication failed");
      });
      observe();
      await Promise.resolve();
      expect(logErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("session snapshot publication failed"),
      );
      observe();
      observe();
      expect(changes()).toHaveLength(2);
      expect(changes()[1]).toMatchObject({ session: { activeModel: "primary" } });
    });
  });
});
