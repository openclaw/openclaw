import { expectDefined } from "@openclaw/normalization-core";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createTestAdmittedRunContext } from "../../agents/admitted-run-context.test-support.js";
import type { OpenClawConfig } from "../../config/config.js";
import { isEmbeddedMode, setEmbeddedMode } from "../../infra/embedded-mode.js";
import {
  getEmbeddedQuestionBroker,
  EmbeddedQuestionBroker,
  setEmbeddedQuestionBroker,
} from "../../infra/embedded-question-broker.js";
import type { AcpRuntimeEvent } from "../../plugin-sdk/acp-runtime.js";
import type { SessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { readSessionWatchdogFailure } from "../../sessions/session-controller.watchdog-error.js";
import { SESSION_WATCHDOG_QUIET_TOOL_MS } from "../../sessions/session-controller.watchdog-state.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { createInternalHookEventPayload } from "../../test-utils/internal-hook-event-payload.js";
import { completeAcpSessionFixture } from "./dispatch-from-config.acp-fixture.test-support.js";
import {
  acpManagerRuntimeMocks,
  acpMocks,
  createDispatcher,
  hookMocks,
  internalHookMocks,
  mocks,
  mockSessionStorePath,
  noAbortResult,
  resetPluginTtsAndThreadMocks,
  sessionBindingMocks,
  sessionStoreMocks,
  setDiscordTestRegistry,
} from "./dispatch-from-config.shared.test-harness.js";
import { createAcpRuntime, createDispatchGate } from "./dispatch-from-config.test-support.js";
import { prepareReplySourceInput } from "./reply-source-binding.js";
import { buildTestCtx } from "./test-ctx.js";

let dispatchReplyFromConfig: typeof import("./dispatch-from-config.js").dispatchReplyFromConfig;
let tryDispatchAcpReplyHook: typeof import("../../plugin-sdk/acpx.js").tryDispatchAcpReplyHook;
let resetInboundDedupe: typeof import("./inbound-dedupe.js").resetInboundDedupe;
let controllerTesting: typeof import("../../sessions/session-controller.test-support.js").testing;
let AcpSessionManager: typeof import("../../acp/control-plane/manager.core.js").AcpSessionManager;
let acpManagerDeps: typeof import("../../acp/control-plane/manager.types.js").DEFAULT_DEPS;

const acpKey = "agent:codex:acp:controller-turns";
const hooks = hookMocks.runner;
const store = sessionStoreMocks;
const cfg = {
  acp: { enabled: true, dispatch: { enabled: true } },
  session: { sendPolicy: { default: "allow" } },
} as OpenClawConfig;

function createGatedRuntime() {
  const started: string[] = [];
  const turns = new Map<string, ReturnType<typeof createDispatchGate<void>>>();
  const gate = (text: string) => {
    let turn = turns.get(text);
    if (!turn) {
      turn = createDispatchGate();
      turns.set(text, turn);
    }
    return turn;
  };
  const runtime = createAcpRuntime([]);
  runtime.runTurn.mockImplementation(async function* (input) {
    started.push(input.text);
    await gate(input.text).wait();
    yield { type: "done" } as AcpRuntimeEvent;
  });
  return {
    runtime,
    started,
    entered: (text: string, work: Promise<unknown>) =>
      awaitGateBeforeSettlement(
        gate(text).started,
        work,
        `ACP work settled before runtime entry: ${text}`,
      ),
    release: (text: string) => gate(text).resolve(),
  };
}

function mockAcpSession(sessionKey: string) {
  const entry = { sessionId: "acp-session-id", updatedAt: Date.now() };
  sessionStoreMocks.entriesBySessionKey.set(sessionKey, entry);
  acpMocks.readAcpSessionEntry.mockImplementation((params: { sessionKey: string }) =>
    params.sessionKey === sessionKey
      ? completeAcpSessionFixture(
          { entry, acp: { agent: "codex" } },
          { sessionKey, storePath: mockSessionStorePath },
        )
      : null,
  );
}

async function dispatchTo(
  sessionKey: string,
  body: string,
  onSourceReserved?: (input: SessionControllerInput) => void,
  dispatcher = createDispatcher(),
) {
  const ctx = buildTestCtx({
    Provider: "discord",
    Surface: "discord",
    OriginatingChannel: "discord",
    AccountId: "default",
    To: "C1",
    SessionKey: sessionKey,
    BodyForAgent: body,
  });
  const source = await prepareReplySourceInput(ctx, cfg, {});
  if (source.input) {
    onSourceReserved?.(source.input);
  }
  return dispatchReplyFromConfig({
    ctx,
    cfg,
    dispatcher,
    replyOptions: source.options,
  });
}

function dispatchWatchdogTurn(body: string, runtime: ReturnType<typeof createAcpRuntime>) {
  mockAcpSession(acpKey);
  acpMocks.requireAcpRuntimeBackend.mockReturnValue({ id: "acpx", runtime });
  const dispatcher = createDispatcher();
  let source: SessionControllerInput | undefined;
  const turn = dispatchTo(
    acpKey,
    body,
    (input) => {
      source = input;
    },
    dispatcher,
  );
  return { turn, dispatcher, getOperation: () => source?.claim?.operation };
}

type ToolStep = Omit<Extract<AcpRuntimeEvent, { type: "tool_call" }>, "type" | "text"> & {
  atMs?: number;
};

describe("dispatchReplyFromConfig ACP controller turns", () => {
  beforeAll(async () => {
    ({ dispatchReplyFromConfig } = await import("./dispatch-from-config.js"));
    ({ tryDispatchAcpReplyHook } = await import("../../plugin-sdk/acpx.js"));
    ({ resetInboundDedupe } = await import("./inbound-dedupe.js"));
    ({ testing: controllerTesting } =
      await import("../../sessions/session-controller.test-support.js"));
    ({ AcpSessionManager } = await import("../../acp/control-plane/manager.core.js"));
    ({ DEFAULT_DEPS: acpManagerDeps } = await import("../../acp/control-plane/manager.types.js"));
  });

  let replyDispatchEntries: string[];
  let manager: InstanceType<typeof AcpSessionManager>;

  beforeEach(() => {
    setDiscordTestRegistry();
    controllerTesting.resetSessionControllerForTest();
    resetInboundDedupe();
    resetPluginTtsAndThreadMocks();
    mocks.tryFastAbortFromMessage.mockResolvedValue(noAbortResult);
    for (const mock of [...Object.values(hooks), ...Object.values(acpMocks)]) {
      mock.mockReset();
    }
    manager = new AcpSessionManager({
      ...acpManagerDeps,
      prepareSessionControlRead: async (params) => {
        const readCurrent = async () => {
          params.assertCurrent?.();
          const session = completeAcpSessionFixture(acpMocks.readAcpSessionEntry(params), {
            ...params,
            storePath: sessionStoreMocks.resolveSessionStorePathCore(),
          });
          if (!session) {
            throw new Error(`Expected ACP session fixture: ${params.sessionKey}`);
          }
          return { session, entry: session.entry };
        };
        return {
          initialRead: await readCurrent(),
          readCurrent,
          assertCurrent: () => params.assertCurrent?.(),
          release: () => {},
        };
      },
    });
    acpManagerRuntimeMocks.getAcpSessionManager.mockReturnValue(manager);
    replyDispatchEntries = [];
    hooks.hasHooks.mockReset().mockImplementation((name?: string) => name === "reply_dispatch");
    hooks.runReplyDispatch.mockReset().mockImplementation(async (event: unknown, ctx: unknown) => {
      replyDispatchEntries.push(String((event as { sessionKey?: string }).sessionKey));
      return (await tryDispatchAcpReplyHook(event as never, ctx as never)) ?? undefined;
    });
    internalHookMocks.createInternalHookEvent
      .mockReset()
      .mockImplementation(createInternalHookEventPayload);
    internalHookMocks.triggerInternalHook.mockReset();
    store.currentEntry = undefined;
    store.entriesBySessionKey.clear();
    const readSessionEntry = (scope: unknown) => {
      if (
        !scope ||
        typeof scope !== "object" ||
        !("sessionKey" in scope) ||
        typeof scope.sessionKey !== "string"
      ) {
        throw new Error("Expected session lookup scope");
      }
      return store.entriesBySessionKey.get(scope.sessionKey);
    };
    for (const load of [store.loadSessionEntry, store.loadSessionStoreEntry]) {
      load.mockReset().mockImplementation(readSessionEntry);
    }
    store.resolveSessionStorePathCore.mockReset().mockReturnValue(mockSessionStorePath);
    sessionBindingMocks.listBySession.mockReset().mockReturnValue([]);
    sessionBindingMocks.resolveByConversation.mockReset().mockReturnValue(null);
  });

  it.for(["accepted", "persistence-failed", "closed"] as const)(
    "settles a bound channel answer without replay: %s",
    async (outcome, { signal }) => {
      const { dispatchInboundMessageWithRoutedChannelDispatcher } = await import("../dispatch.js");
      mockAcpSession(acpKey);
      const boundAt = Date.now();
      sessionBindingMocks.resolveByConversation.mockImplementation((conversation) => ({
        bindingId: `binding-${conversation.conversationId}`,
        targetSessionKey: acpKey,
        targetKind: "session",
        status: "active",
        boundAt,
        conversation,
      }));
      const promptDelivered = createDeferred();
      const response = createDeferred<unknown>();
      const release = createDeferred();
      const cancel = new AbortController();
      const runtime = createAcpRuntime([]);
      const started: string[] = [];
      runtime.runTurn.mockImplementation(async function* (input) {
        started.push(input.text);
        if (input.text === "ask") {
          if (!input.onElicitation) {
            throw new Error("missing ACP elicitation handler");
          }
          response.resolve(
            await input.onElicitation(
              {
                mode: "form",
                sessionId: "acp-session",
                toolCallId: "color",
                message: "Choose a color",
                requestedSchema: {
                  type: "object",
                  properties: {
                    question_0: {
                      type: "string",
                      title: "Color",
                      oneOf: [
                        { const: "Red", title: "Red" },
                        { const: "Blue", title: "Blue" },
                      ],
                    },
                    question_0_custom: { type: "string", title: "Other" },
                  },
                },
              },
              { requestId: "color", signal: cancel.signal },
            ),
          );
          await release.promise;
        }
        yield { type: "done" };
      });
      acpMocks.requireAcpRuntimeBackend.mockReturnValue({ id: "acpx", runtime });
      const answerSettled = vi.fn();
      const errors: string[] = [];
      const dispatches: Promise<unknown>[] = [];
      const send = (
        body: string,
        recorder?: ReturnType<typeof createUserTurnTranscriptRecorder>,
        channel = "C1",
      ) => {
        const ctx = buildTestCtx({
          Provider: "discord",
          Surface: "discord",
          OriginatingChannel: "discord",
          AccountId: "default",
          From: channel,
          To: channel,
          SenderId: "U1",
          SessionKey: `agent:main:discord:channel:${channel}`,
          Body: body,
          RawBody: body,
          CommandBody: body,
          BodyForAgent: body,
          MessageSid: `m-${body}`,
        });
        const dispatch = dispatchInboundMessageWithRoutedChannelDispatcher({
          ctx,
          cfg,
          replyOptions: { userTurnTranscriptRecorder: recorder },
          dispatcherOptions: {
            deliver: async (payload) => {
              if (payload.isError && payload.text) {
                errors.push(payload.text);
              }
              if (payload.text?.includes("Red")) {
                promptDelivered.resolve();
              }
            },
            onSettled: body === "1" ? answerSettled : undefined,
          },
        });
        dispatches.push(dispatch);
        return dispatch;
      };
      const previousBroker = getEmbeddedQuestionBroker();
      const wasEmbedded = isEmbeddedMode();
      const broker = new EmbeddedQuestionBroker(createTestGatewayScheduler());
      setEmbeddedMode(true);
      setEmbeddedQuestionBroker(broker);
      const first = send("ask");
      onTestFinished(() => {
        broker.stop();
        setEmbeddedQuestionBroker(previousBroker);
        setEmbeddedMode(wasEmbedded);
      });
      onTestFinished(async () => {
        cancel.abort();
        release.resolve();
        await Promise.allSettled(dispatches);
      });
      await withinTest(promptDelivered.promise, signal);
      if (outcome === "closed") {
        const { id } = expectDefined(broker.list().questions[0], "open ACP question");
        const resolve = broker.resolve.bind(broker);
        vi.spyOn(broker, "resolve").mockImplementationOnce((params) => {
          resolve({ id, cancel: true });
          return resolve(params);
        });
        const answer = send("1");
        await withinTest(response.promise, signal);
        await nextEventLoopTurn();
        expect(errors).toEqual([]);
        release.resolve();
        await withinTest(Promise.all([first, answer]), signal);
        expect(errors).toEqual(["The question is no longer available for this answer."]);
        expect(started).toEqual(["ask"]);
        return;
      }
      if (outcome === "persistence-failed") {
        const recorder = createUserTurnTranscriptRecorder({
          input: { text: "1" },
          target: () => undefined,
        });
        const persist = vi
          .spyOn(recorder, "persistApproved")
          .mockRejectedValue(new Error("fixture persistence failed"));
        const answer = send("1", recorder);
        await expect(withinTest(answer, signal)).rejects.toThrow(/^fixture persistence failed$/);
        expect(persist).toHaveBeenCalledOnce();
        cancel.abort();
        release.resolve();
        await withinTest(first, signal);
        await withinTest(send("1"), signal);
        await withinTest(send("next"), signal);
        expect(started).toEqual(["ask", "next"]);
        return;
      }
      const otherChannel = send("2", undefined, "C2");
      await vi.waitFor(() => expect(replyDispatchEntries).toEqual([acpKey, acpKey]));
      const answer = send("1");
      expect(await withinTest(response.promise, signal)).toEqual({
        action: "accept",
        content: { question_0: "Red" },
      });
      await withinTest(answer, signal);
      expect(answerSettled).toHaveBeenCalledOnce();
      release.resolve();
      await withinTest(Promise.all([first, otherChannel]), signal);
      await withinTest(send("next"), signal);
      expect(started).toEqual(["ask", "2", "next"]);
    },
  );

  it.each(["tool result", "thought", "noise"] as const)(
    "tracks ACP reply progress when the backend emits %s",
    async (activity) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const observed = createDispatchGate();
      const runtime = createAcpRuntime([]);
      const completed: AcpRuntimeEvent = {
        type: "tool_call",
        toolCallId: "tool-1",
        status: "completed",
        text: "fixture result",
      };
      runtime.runTurn.mockImplementation(async function* () {
        vi.setSystemTime(start + 60_000);
        yield completed;
        vi.setSystemTime(start + 300_000);
        if (activity === "tool result") {
          yield { ...completed, toolCallId: "tool-2" };
        } else if (activity === "thought") {
          yield { type: "text_delta", text: "Working in ACP", stream: "thought" };
        } else {
          yield completed;
          yield { ...completed, status: "in_progress" };
          yield { type: "tool_call", status: "in_progress", text: "unidentified tool" };
          yield { type: "text_delta", text: " " };
          yield { type: "status", text: "usage update", tag: "usage_update" };
        }
        await observed.wait();
        yield { type: "done" };
      });
      const { turn, getOperation } = dispatchWatchdogTurn(activity, runtime);
      try {
        await awaitGateBeforeSettlement(observed.started, turn, "ACP output was not consumed");
        const watchdog = getOperation()?.watchdog;
        expect(watchdog?.snapshot().semanticProgressAtMs).toBe(
          start + (activity === "noise" ? 60_000 : 300_000),
        );
        vi.setSystemTime(start + 435_000);
        expect(watchdog?.decide().action).toBe(activity === "noise" ? "stop" : "observe");
        observed.resolve();
        await turn;
      } finally {
        observed.resolve();
        await Promise.allSettled([turn]);
        vi.useRealTimers();
      }
    },
  );

  it("keeps a quiet background ACP command alive past the quiet-tool allowance and delivers the final reply", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const toolStarted = createDispatchGate();
    const toolCompleted = createDispatchGate();
    const runtime = createAcpRuntime([]);
    runtime.runTurn.mockImplementation(async function* () {
      await vi.advanceTimersByTimeAsync(10_000);
      yield {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "long-tool",
        status: "in_progress",
        kind: "execute",
        title: "cargo build",
        text: "Running cargo build",
        rawInput: { CommandLine: "cargo build" },
      };
      await vi.advanceTimersByTimeAsync(20_000);
      yield { type: "text_delta", text: "Waiting for the build. " };
      await toolStarted.wait();
      await vi.advanceTimersByTimeAsync(start + 20 * 60_000 - Date.now());
      yield {
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "long-tool",
        status: "completed",
        kind: "execute",
        text: "Build finished",
      };
      await toolCompleted.wait();
      yield { type: "text_delta", text: "Build succeeded." };
      yield { type: "done" };
    });
    const { turn, dispatcher, getOperation } = dispatchWatchdogTurn("run long build", runtime);
    try {
      await awaitGateBeforeSettlement(toolStarted.started, turn, "ACP tool start was not consumed");
      const operation = expectDefined(getOperation(), "ACP reply operation");
      const watchdog = operation.watchdog;
      expect(watchdog.snapshot().semanticProgressAtMs).toBe(start + 30_000);
      expect(watchdog.snapshot().tools).toEqual([
        expect.objectContaining({
          toolCallId: "long-tool",
          toolName: "acp:execute",
          startedAtMs: start + 10_000,
          deadlineAtMs: start + 10_000 + SESSION_WATCHDOG_QUIET_TOOL_MS,
        }),
      ]);
      for (const elapsedMs of [435_000, 16 * 60_000]) {
        await vi.advanceTimersByTimeAsync(start + elapsedMs - Date.now());
        expect(await watchdog.tick()).toMatchObject({ action: "observe", reason: "exec_running" });
      }
      expect(operation.abortSignal.aborted).toBe(false);

      toolStarted.resolve();
      await awaitGateBeforeSettlement(
        toolCompleted.started,
        turn,
        "ACP tool completion was not consumed",
      );
      expect(watchdog.snapshot().tools).toEqual([]);
      expect(watchdog.snapshot().semanticProgressAtMs).toBe(start + 20 * 60_000);
      expect(watchdog.snapshot().lastProgressReason).toBe("acp:tool_completed");

      toolCompleted.resolve();
      await turn;
      expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining("Build succeeded.") }),
      );
      expect(dispatcher.sendFinalReply).not.toHaveBeenCalledWith(
        expect.objectContaining({ isError: true }),
      );
    } finally {
      toolStarted.resolve();
      toolCompleted.resolve();
      await Promise.allSettled([turn]);
      vi.useRealTimers();
    }
  });

  it("stops a hung non-command ACP tool call once the quiet-tool allowance from its first running update expires", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    using _ = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const start = Date.now();
    const updatesConsumed = createDispatchGate();
    let runtimeSignalAborted = false;
    const runtime = createAcpRuntime([]);
    runtime.runTurn.mockImplementation(async function* (input) {
      vi.setSystemTime(start + 60_000);
      yield {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "hung-tool",
        status: "pending",
        kind: "fetch",
        text: "Starting hung tool",
      };
      for (const elapsedMs of [300_000, 600_000]) {
        await vi.advanceTimersByTimeAsync(start + elapsedMs - Date.now());
        yield {
          type: "tool_call",
          tag: "tool_call_update",
          toolCallId: "hung-tool",
          status: "in_progress",
          kind: "fetch",
          text: "Still running",
        };
      }
      await updatesConsumed.wait();
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          runtimeSignalAborted = true;
          resolve();
        };
        if (input.signal?.aborted) {
          onAbort();
        } else {
          input.signal?.addEventListener("abort", onAbort, { once: true });
        }
      });
      yield { type: "done", status: "cancelled", stopReason: "cancel" };
    });
    const { turn, getOperation } = dispatchWatchdogTurn("run hung tool", runtime);
    try {
      await awaitGateBeforeSettlement(
        updatesConsumed.started,
        turn,
        "ACP tool updates were not consumed",
      );
      const operation = expectDefined(getOperation(), "ACP reply operation");
      const watchdog = operation.watchdog;
      const expectedDeadline = start + 300_000 + SESSION_WATCHDOG_QUIET_TOOL_MS;
      expect(watchdog.snapshot().semanticProgressAtMs).toBe(start);
      expect(watchdog.snapshot().tools).toEqual([
        expect.objectContaining({
          toolCallId: "hung-tool",
          toolName: "acp:fetch",
          startedAtMs: start + 300_000,
          deadlineAtMs: expectedDeadline,
        }),
      ]);
      updatesConsumed.resolve();

      await vi.advanceTimersByTimeAsync(expectedDeadline - 1 - Date.now());
      expect((await watchdog.tick()).action).toBe("observe");
      expect(operation.abortSignal.aborted).toBe(false);

      vi.setSystemTime(expectedDeadline);
      expect(watchdog.decide()).toMatchObject({
        action: "stop",
        reason: "semantic_stall",
        deadlineAtMs: expectedDeadline,
      });
      await watchdog.tick();
      expect(operation.abortSignal.aborted).toBe(true);
      expect(operation.recoveryClassification).toBe("semantic_stall");
      expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
      expect(readSessionWatchdogFailure(operation.abortSignal.reason)).toMatchObject({
        staleReason: "no_activity",
        pendingTools: [
          expect.objectContaining({
            toolCallId: "hung-tool",
            toolName: "acp:fetch",
            explicitDeadline: false,
          }),
        ],
      });

      await turn;
      await operation.ownerSettlement;
      expect(runtimeSignalAborted).toBe(true);
      expect(watchdog.snapshot().tools).toEqual([]);
    } finally {
      updatesConsumed.resolve();
      await Promise.allSettled([turn]);
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "stops six minutes after a command ends in silence",
      events: [
        { toolCallId: "cmd", status: "pending", kind: "execute", rawInput: { command: "build" } },
        { toolCallId: "cmd", status: "in_progress" },
        { atMs: 20 * 60_000, toolCallId: "cmd", status: "failed" },
      ],
      observedAtMs: 26 * 60_000 - 1,
      stoppedAtMs: 26 * 60_000,
    },
    {
      name: "keeps a hung tool's turn while a command runs beside it",
      events: [
        { toolCallId: "hung", status: "in_progress", kind: "fetch" },
        { toolCallId: "cmd", status: "pending", kind: "execute" },
        { toolCallId: "cmd", status: "in_progress", rawInput: { command: "build" } },
      ],
      observedAtMs: 60 * 60_000,
    },
    {
      name: "limits an approved MCP call that reports itself as execute",
      events: [
        {
          toolCallId: "mcp",
          status: "in_progress",
          kind: "execute",
          rawInput: { server: "probe", tool: "note", arguments: { command: "build" } },
        },
        { toolCallId: "mcp", status: "pending", kind: "execute" },
        { toolCallId: "mcp", status: "in_progress" },
      ],
      observedAtMs: 15 * 60_000 - 1,
      stoppedAtMs: 15 * 60_000,
    },
  ] as const)("$name", async ({ events, observedAtMs, ...expected }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    using _ = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const start = Date.now();
    const consumed = createDispatchGate();
    const runtime = createAcpRuntime([]);
    runtime.runTurn.mockImplementation(async function* (input) {
      for (const { atMs = 0, ...event } of events as readonly ToolStep[]) {
        vi.setSystemTime(start + atMs);
        yield { type: "tool_call", text: "tool", ...event };
      }
      await consumed.wait();
      if (!input.signal?.aborted) {
        await new Promise((resolve) => {
          input.signal?.addEventListener("abort", resolve, { once: true });
        });
      }
      yield { type: "done", status: "cancelled", stopReason: "cancel" };
    });
    const { turn, getOperation } = dispatchWatchdogTurn("run tools", runtime);
    let operation: NonNullable<SessionControllerInput["claim"]>["operation"] | undefined;
    try {
      await awaitGateBeforeSettlement(consumed.started, turn, "ACP tools were not consumed");
      operation = expectDefined(getOperation(), "ACP reply operation");
      await vi.advanceTimersByTimeAsync(start + observedAtMs - Date.now());
      expect(await operation.watchdog.tick()).toMatchObject({ action: "observe" });
      const { stoppedAtMs } = expected;
      if (stoppedAtMs !== undefined) {
        vi.setSystemTime(start + stoppedAtMs);
        expect(operation.watchdog.decide()).toMatchObject({
          action: "stop",
          reason: "semantic_stall",
        });
        await operation.watchdog.tick();
      } else {
        operation.abortByUser();
      }
      expect(operation.abortSignal.aborted).toBe(true);
      consumed.resolve();
      await turn;
    } finally {
      operation?.abortByUser();
      consumed.resolve();
      await Promise.allSettled([turn]);
      vi.useRealTimers();
    }
  });

  it("holds a paused ACP message until it is resumed and lets a newer one pass", async () => {
    mockAcpSession(acpKey);
    const gated = createGatedRuntime();
    acpMocks.requireAcpRuntimeBackend.mockReturnValue({ id: "acpx", runtime: gated.runtime });
    const inputs = new Map<string, SessionControllerInput>();
    const send = (text: string) =>
      dispatchTo(acpKey, text, (input) => {
        inputs.set(text, input);
      });
    const waiting = (text: string) =>
      vi.waitFor(() => expect(inputs.get(text)?.phase).toBe("waiting"), { timeout: 10_000 });
    const turns = [send("running")];
    try {
      await gated.entered("running", turns[0]!);
      turns.push(send("paused"));
      await waiting("paused");
      const paused = expectDefined(inputs.get("paused"), "paused ACP input");
      paused.paused = true;
      turns.push(send("newer"));
      await waiting("newer");
      gated.release("running");
      await turns[0];
      await vi.waitFor(() => expect(gated.started).toEqual(["running", "newer"]), {
        timeout: 10_000,
      });
      gated.release("newer");
      await turns[2];
      await nextEventLoopTurn();
      expect(gated.started).toEqual(["running", "newer"]);
      paused.paused = undefined;
      paused.mailbox.wake();
      await gated.entered("paused", turns[1]!);
      expect(gated.started).toEqual(["running", "newer", "paused"]);
    } finally {
      for (const text of ["running", "paused", "newer"]) {
        gated.release(text);
      }
      const paused = inputs.get("paused");
      if (paused) {
        paused.paused = undefined;
        paused.mailbox.wake();
      }
      await Promise.allSettled(turns);
    }
  });

  it.each(["agent", "bound"] as const)(
    "serializes channel dispatch behind a %s ACP turn",
    async (first) => {
      mockAcpSession(acpKey);
      const gated = createGatedRuntime();
      acpMocks.requireAcpRuntimeBackend.mockReturnValue({ id: "acpx", runtime: gated.runtime });
      if (first === "bound") {
        sessionBindingMocks.resolveByConversation.mockReturnValue({
          bindingId: "binding-controller",
          targetSessionKey: acpKey,
          targetKind: "session",
          status: "active",
          boundAt: Date.now(),
          conversation: { channel: "discord", accountId: "default", conversationId: "C1" },
        });
      }
      const firstTurn =
        first === "bound"
          ? dispatchTo("agent:main:discord:channel:C1", first)
          : manager.runTurn({
              admittedRunContext: createTestAdmittedRunContext("agent-run"),
              cfg,
              sessionKey: acpKey,
              provenance: "system",
              text: "agent",
              mode: "prompt",
              requestId: "agent-run",
            });
      const second = first === "agent" ? "prompt" : "direct";
      let pending: ReturnType<typeof dispatchTo> | undefined;
      try {
        await gated.entered(first, firstTurn);
        sessionBindingMocks.resolveByConversation.mockReturnValue(null);
        let input: SessionControllerInput | undefined;
        pending = dispatchTo(acpKey, second, (reserved) => {
          input = reserved;
        });
        if (first === "agent") {
          await vi.waitFor(() => expect(input?.phase).toBe("waiting"), { timeout: 10_000 });
        } else {
          await nextEventLoopTurn();
        }
        expect(replyDispatchEntries).toEqual(first === "agent" ? [] : [acpKey]);
        gated.release(first);
        await firstTurn;
        await gated.entered(second, pending);
        gated.release(second);
        await pending;
        expect(gated.started).toEqual([first, second]);
      } finally {
        gated.release(first);
        gated.release(second);
        await Promise.allSettled([firstTurn, pending]);
      }
    },
  );
});
