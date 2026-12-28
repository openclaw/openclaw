import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { observeCandidateGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import { buildEmbeddedAttemptToolRunContext } from "../../agents/embedded-agent-runner/run/attempt-tool-run-context.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelIngressDrain,
} from "../../channels/message/ingress-drain.js";
import {
  createTestIngressQueue,
  withTempState,
} from "../../channels/message/ingress-drain.test-helpers.js";
import { withSystemEventOwner } from "../../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { expectNoCalls } from "../../test-utils/mock-call-assertions.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { buildEmbeddedRunContext } from "./agent-runner-utils.js";
import {
  createFollowupTurnTestTurn as createTurn,
  executeFollowupTurnForTest as executeFollowupTurn,
  executeQueuedFollowupTurnForTest,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import { buildInboundUserContext, formatThreadStarterNote } from "./inbound-meta.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";
import * as inputAdmission from "./reply-input-admission.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import type { AdmittedFollowupTurn } from "./reply-turn-admission.types.js";
import { createMockReplyOperation, createMockTypingController } from "./test-helpers.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

const state = getFollowupTurnTestState();
function mockExecution(run: (params: AgentTurnParams) => void | Promise<void>) {
  state.execute.mockImplementation(async (params: AgentTurnParams) => {
    await run(params);
    return { runId: "run-1", outcome: { kind: "rejected", payload: { text: "done" } } };
  });
}

function sessionTurn(current: NonNullable<AdmittedFollowupTurn["session"]["current"]>) {
  return createTurn({ session: { kind: "session", key: "main", current, publish: () => {} } });
}

beforeEach(resetFollowupTurnTestState);

type FollowupTurnParams = Parameters<typeof executeFollowupTurn>[0];

function executeTestTurn(
  params: Omit<FollowupTurnParams, "defaults" | "onToolResult" | "onCompactionNoticePayload"> &
    Partial<Pick<FollowupTurnParams, "onToolResult" | "onCompactionNoticePayload">> & {
      defaults?: Partial<FollowupTurnParams["defaults"]>;
      opts?: FollowupTurnParams["defaults"]["opts"];
    },
) {
  return executeFollowupTurn({
    ...params,
    defaults: {
      typing: createMockTypingController(),
      typingMode: "never",
      defaultModel: "claude",
      ...params.defaults,
      ...(params.opts ? { opts: params.opts } : {}),
    },
    onToolResult: params.onToolResult ?? vi.fn(async () => {}),
    onCompactionNoticePayload: params.onCompactionNoticePayload ?? vi.fn(async () => {}),
  });
}

describe("executeFollowupTurn queue overflow notice", () => {
  it.each([
    [
      "old",
      [
        'Dropped 2 queued messages because the session queue was full (drop: old). Latest sender: "Grace".',
      ],
    ],
    ["summarize", []],
    ["new", []],
  ] as const)("tells the next queued turn about drop:%s evictions", async (dropPolicy, notices) => {
    const q = createQueueCase({ mode: "followup", cap: 2, dropPolicy });
    const sessionKey = `agent:agent:${q.key}`;
    for (const sender of ["Ada", "Grace", "Linus", "Ana"]) {
      q.enqueue({ prompt: `private note from ${sender}` }, { sessionKey, senderName: sender });
    }
    const session: AdmittedFollowupTurn["session"] = {
      kind: "session",
      key: sessionKey,
      current: () => ({ sessionId: "session", updatedAt: 1 }),
      publish: () => {},
    };
    await executeTestTurn({ turn: createTurn({ session }) });
    await executeTestTurn({ turn: createTurn({ session }) });
    const modelContexts = state.execute.mock.calls.map(
      ([params]) =>
        (params as AgentTurnParams).followupRun.currentInboundContext?.fragments?.map((fragment) =>
          fragment.text.replace(/^System: \[[^\]]+\] /, ""),
        ) ?? [],
    );
    expect(modelContexts).toEqual([notices, []]);
    clearFollowupQueue(q.key, "reset");
  });
});

describe("executeFollowupTurn", () => {
  it.each([
    ["telegram", "direct", "123", "telegram:123"],
    ["telegram", "group", "-100456", "telegram:-100456"],
    ["feishu", "direct", "oc_chat", "user:ou_sender"],
    ["telegram", "group", undefined, "telegram:-100789"],
  ] as const)(
    "keeps the captured chat separate from the requester and route for queued %s %s tools (%s)",
    async (channel, chatType, chatId, to) => {
      const turn = createTurn();
      turn.queued.originatingChannel = channel;
      turn.queued.originatingChatType = chatType;
      turn.queued.originatingChatId = chatId;
      turn.queued.originatingTo = to;
      turn.queued.originatingThreadId = chatType === "group" ? 42 : undefined;
      const { sessionCtx } = await executeTestTurn({ turn });
      const plugin = createChannelTestPluginBase({ id: channel });
      const registry = createTestRegistry([{ pluginId: channel, plugin, source: "test" }]);
      const embedded = withPluginRuntimeRegistryScope(registry, () =>
        buildEmbeddedRunContext({ run: turn.queued.run, sessionCtx, hasRepliedRef: undefined }),
      );
      expect(buildEmbeddedAttemptToolRunContext(embedded)).toMatchObject({
        nativeChannelId: chatId,
        senderId: "user-1",
        agentAccountId: "acct-1",
        messageTo: to,
        messageThreadId: turn.queued.originatingThreadId,
      });
    },
  );

  it.each(["watch", "user"])(
    "settles queued input when the %s stops before dispatch",
    async (stop) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        const q = createQueueCase({ mode: "followup", debounceMs: 0 });
        const watch = new AbortController();
        const source = createTurn().queued;
        source.run.sessionKey = q.key;
        source.run.sessionId = q.key;
        const guid = "queued-guid";
        source.messageId = guid;
        const drain = createChannelIngressDrain({
          queue,
          abortSignal: watch.signal,
          dispatchClaimedEvent: (_event, lifecycle) => {
            source.abortSignal = lifecycle.abortSignal;
            source.turnAdoptionLifecycle =
              bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle;
            expect(q.add(source)).toBe(true);
            return { kind: "deferred" };
          },
        });
        const replayed: string[] = [];
        const next = createChannelIngressDrain({
          queue,
          dispatchClaimedEvent: async (event, lifecycle) => {
            replayed.push(event.id);
            await lifecycle.onAdopted();
          },
        });
        const create = inputAdmission.createReplyInputAdmission;
        const stopAfterAdmission = vi.fn((operation: AdmittedFollowupTurn["operation"]) => {
          if (stop === "watch") {
            watch.abort(new Error("watch stopped"));
          } else {
            expect(operation.abortByUser()).toBe(true);
          }
        });
        using _admission = vi
          .spyOn(inputAdmission, "createReplyInputAdmission")
          .mockImplementationOnce((params) => {
            const admission = create(params);
            return {
              ...admission,
              async admitUserTurn(recorder) {
                await admission.admitUserTurn(recorder);
                stopAfterAdmission(params.replyOperation);
              },
            };
          });
        try {
          await queue.enqueue(guid, { text: source.prompt });
          await drain.drainOnce();
          await drain.waitForIdle();
          expect(await queue.listClaims()).toMatchObject([{ id: guid }]);
          assert(source.controllerInput);
          const settlement = source.controllerInput.settlement.promise;
          q.start(async (queued) => {
            await executeQueuedFollowupTurnForTest(queued, { runId: "queued-stop", admit: true });
          });
          if (stop === "watch") {
            await expect(settlement).rejects.toThrow("ingress dispatch stopped");
            const pending = await queue.listPending();
            expect(pending).toMatchObject([{ id: guid, attempts: 0 }]);
            expect(pending[0]?.lastError).toBeUndefined();
          } else {
            await settlement;
            expect(watch.signal.aborted).toBe(false);
            expect((await queue.enqueue(guid, { text: source.prompt })).kind).toBe("completed");
          }
          expect(stopAfterAdmission).toHaveBeenCalledOnce();
          expect(state.execute).not.toHaveBeenCalled();
          expect(await queue.listClaims()).toEqual([]);
          await next.drainOnce();
          await next.waitForIdle();
          expect(await next.drainOnce()).toMatchObject({ started: 0 });
          expect(replayed).toEqual(stop === "watch" ? [guid] : []);
        } finally {
          clearFollowupQueue(q.key, "reset");
          await Promise.allSettled([source.controllerInput?.settlement.promise]);
          drain.dispose();
          next.dispose();
        }
      });
    },
  );

  it.each(["edit", "failure", "delete"])("keeps history on queued opener %s", async (action) => {
    const q = createQueueCase({ mode: "followup", debounceMs: 0 });
    let body = "Thursday";
    let rowsAtClose: number | undefined;
    const entries = [
      { sender: "Ada", body: "Thursday" },
      { sender: "Lin", body: "Dock 3" },
    ];
    const readBody = vi.fn((entry: (typeof entries)[number]) => {
      if (entry === entries[1]) {
        throw new Error("reader unavailable");
      }
      return body;
    });
    const source = createTurn().queued;
    source.run.sessionKey = q.key;
    source.run.sessionId = q.key;
    const ownBlock = "Thursday\nDock 3";
    const info = buildInboundUserContext({ ChatType: "group", ThreadLabel: "Port 3000" }).text;
    const opener = formatThreadStarterNote("Port 3000");
    source.turnAdoptionLifecycle = {
      admission: "exclusive",
      onAdopted: () => {},
      queuedThreadStarter: {
        body: "Port 3000",
        label: "Port 3000",
        read: async () => {
          if (action === "delete") {
            return { body: null, label: "Slack thread #room" };
          }
          if (action === "failure") {
            throw new Error("opener unavailable");
          }
          return { body: "Port 4000", label: "Port 4000" };
        },
      },
    };
    source.currentInboundContext = {
      text: [info, ownBlock, opener, "Retired goal"].join("\n\n"),
      fragments: [info, ownBlock, opener].map((text) => ({ kind: "conversation-data", text })),
      injectedGoalContexts: ["Retired goal"],
    };
    bindQueuedGroupHistory(source, {
      owner: Symbol("history"),
      key: "history",
      includesSender: () => true,
      own: entries.map((entry) => ({
        senderIds: [entry.sender],
        line: entry.body,
        editable: { entry, format: (value: string) => value },
      })),
      carried: [{ senderIds: ["Jo"], line: "Earlier note" }],
      spare: 0,
      ownBlock,
      retainQueuedRows: (pending, until) => {
        until.addEventListener("abort", () => {
          rowsAtClose = pending().length;
        });
        return readBody;
      },
    });
    const execution = createDeferred();
    try {
      expect(q.add(source)).toBe(true);
      q.start((queued) =>
        executeQueuedFollowupTurnForTest(queued, {
          runId: "history-followup",
          admit: true,
          opts: {
            onQueuedFollowupAdmitted: async () => {
              body = "Friday";
              expect(readBody).not.toHaveBeenCalled();
              enqueueSystemEvent(
                "Late notice",
                withSystemEventOwner({ sessionKey: q.key }, source.run.agentId),
              );
            },
          },
        }).then(() => execution.resolve(), execution.reject),
      );
      await execution.promise;
      await source.controllerInput!.settlement.promise;
      expect(state.execute).toHaveBeenCalledOnce();
      const input = (state.execute.mock.calls[0]![0] as AgentTurnParams).followupRun;
      expect(readBody.mock.calls.map(([entry]) => entry)).toEqual(entries);
      expect(rowsAtClose).toBe(0);
      const context = input.currentInboundContext;
      expect(context?.text).toMatch(/Earlier note[\s\S]+Friday\nDock 3[\s\S]+Late notice/);
      const failed = action === "failure";
      const expected = failed ? "Port 3000" : "Port 4000";
      for (const view of [context?.text, context?.fragments?.map((f) => f.text).join("\n")]) {
        expect(view).toContain("Earlier note");
        if (action === "delete") {
          expect(view).not.toContain("[Thread starter");
          expect(view).toContain('"thread_label":"Slack thread #room"');
        } else {
          expect(view).toContain(formatThreadStarterNote(expected));
          expect(view).toContain(`"thread_label":"${expected}"`);
        }
        expect(view).not.toContain(failed ? "Port 4000" : "Port 3000");
      }
      expect(context?.text).not.toContain("Retired goal");
    } finally {
      clearFollowupQueue(q.key, "reset");
    }
  });

  it.each([
    { typingMode: "instant", speaking: false },
    { typingMode: "instant", speaking: true },
    { typingMode: "message", speaking: false },
    { typingMode: "never", speaking: true },
  ] as const)(
    "keeps automatic Goal typing text-driven (mode=$typingMode speaking=$speaking)",
    async ({ typingMode, speaking }) => {
      const turn = sessionTurn(() => ({
        sessionId: "session",
        updatedAt: 1,
        verboseLevel: "off",
      }));
      turn.queued = buildTranscriptFollowupRun(turn.queued, {
        prompt: "Continue the active goal",
        sourceTool: "session_goal_continue",
        expiredSkillAuthoringMessage: "Automatic continuation",
      });
      let active = false;
      const typing = createMockTypingController({
        startTypingOnText: vi.fn(async () => {
          active = true;
        }),
        isActive: vi.fn(() => active),
      });
      mockExecution(async (params) => {
        await params.typingSignals.signalRunStart();
        await params.typingSignals.signalExecutionActivity?.();
        await params.typingSignals.signalToolStart();
        if (speaking) {
          await params.typingSignals.signalTextDelta("Visible reply");
          await params.typingSignals.signalExecutionActivity?.();
        }
      });
      const result = await executeTestTurn({ turn, defaults: { typing, typingMode } });
      await result.progress.drain();
      expect(typing.startTypingLoop).not.toHaveBeenCalled();
      const typed = speaking && typingMode !== "never";
      expect(typing.startTypingOnText).toHaveBeenCalledTimes(typed ? 1 : 0);
      expect(typing.refreshTypingTtl).toHaveBeenCalledTimes(typed ? 1 : 0);
    },
  );

  it("starts message-mode typing on execution activity for a person's queued turn", async () => {
    const turn = sessionTurn(() => ({ sessionId: "session", updatedAt: 1, verboseLevel: "off" }));
    const typing = createMockTypingController();
    mockExecution(async (params) => {
      await params.typingSignals.signalExecutionActivity?.();
    });
    const result = await executeTestTurn({ turn, defaults: { typing, typingMode: "message" } });
    await result.progress.drain();
    expect(typing.startTypingLoop).toHaveBeenCalledTimes(1);
  });

  it("keeps preflight ownership on source receipts without changing newer runner state", async () => {
    const receipts: ReplyOperationRunState[] = [{}, {}];
    const newerReceipt: ReplyOperationRunState = {};
    const turn = createTurn();
    turn.queued.replyOperationRunStates = receipts;
    turn.preflightFailurePayload = { text: "preflight failed" };

    await executeTestTurn({
      turn,
      defaults: {
        opts: { [REPLY_OPERATION_RUN_STATE]: newerReceipt },
      },
    });

    for (const receipt of receipts) {
      expect(receipt.agentTurnOwner).toBe(turn.operation);
    }
    expect(newerReceipt).toEqual({});
    expect(state.execute).not.toHaveBeenCalled();
  });

  it("gives queued media to its completion owner", async () => {
    const turn = createTurn();
    turn.queued.queuedFollowupReplyDisposition = {
      kind: "deliver",
      deliver: Object.assign(async () => {}, { ownsCompletion: () => true }),
    };
    await executeTestTurn({ turn });
    expect(state.execute.mock.calls[0]?.[0]?.followupRun.run.mediaNormalizationOwner).toBe(
      "gateway",
    );
  });

  it("notifies the queued observer when execution starts", async () => {
    const turn = createTurn();
    const onAgentRunStart = vi.fn();
    turn.queued.runObservers = { onAgentRunStart };
    mockExecution((params) => {
      params.opts?.onAgentRunStart?.("run-1");
    });

    await executeTestTurn({ turn });
    expect(onAgentRunStart).toHaveBeenCalledWith("run-1");
  });

  it("uses turn-owned preference updates for awaited visibility", async () => {
    let verboseLevel: "off" | "full" = "off";
    const turn = sessionTurn(() => ({ sessionId: "session", updatedAt: 1, verboseLevel }));
    const legacy = vi.fn();
    await executeTestTurn({
      turn,
      opts: {
        onVerboseProgressVisibility: legacy,
        onVerboseProgressVisibilityAsync: async (isActive) => {
          expect(await isActive()).toBe(false);
          verboseLevel = "full";
          expect(await isActive()).toBe(true);
          turn.queued.run.verboseLevelOverride = "off";
          expect(await isActive()).toBe(false);
        },
      },
    });
    expect(legacy).not.toHaveBeenCalled();
  });

  it("freezes commentary ownership for a queued on-to-off transition", async () => {
    let verboseLevel: "on" | "off" = "off";
    let isVerboseProgressActive = () => true;
    const turn = sessionTurn(() => ({ sessionId: "session", updatedAt: 1, verboseLevel }));
    mockExecution(() => {
      verboseLevel = "on";
      expect(isVerboseProgressActive()).toBe(false);
    });

    const result = await executeTestTurn({
      turn,
      opts: {
        commentaryPayloadsEnabled: true,
        shouldDeliverCommentaryPayloads: () => isVerboseProgressActive(),
        onVerboseProgressVisibility: (getter) => {
          isVerboseProgressActive = getter;
        },
      },
    });

    expect(result.commentaryPayloadsEnabled).toBe(false);
  });

  it.each(["optional", "required", "result-required"] as const)(
    "uses queued %s requiredness for previews but preserves media",
    async (expectation) => {
      const turn = createTurn();
      turn.queued.run.terminalReplyExpectation = expectation;
      turn.queued.run.verboseLevelOverride = "off";
      const onItemEvent = vi.fn(async () => true);
      const onDurableToolResult = vi.fn(async () => {});
      const media = { mediaUrl: "https://example.test/result.png" };
      mockExecution(async (params) => {
        await params.opts?.onItemEvent?.({ kind: "tool", name: "read", status: "running" });
        await params.opts?.onToolResult?.(media);
      });
      const result = await executeTestTurn({
        turn,
        opts: {
          progressRequiresReply: true,
          suppressDefaultToolProgressMessages: true,
          onItemEvent,
        },
        onToolResult: onDurableToolResult,
      });
      await result.progress.drain();
      expect(onItemEvent).toHaveBeenCalledTimes(expectation !== "optional" ? 1 : 0);
      expect(onDurableToolResult).toHaveBeenCalledExactlyOnceWith(media);
    },
  );

  it("suppresses queued verbose-off preambles with only a static opt-in", async () => {
    const onItemEvent = vi.fn(async () => true as const);
    let preambleVisible: boolean | void = true;
    const turn = sessionTurn(() => ({ sessionId: "session", updatedAt: 1, verboseLevel: "off" }));
    mockExecution(async (params) => {
      preambleVisible = await params.opts?.onItemEvent?.({
        kind: "preamble",
        progressText: "Checking the queued request",
      });
    });

    const result = await executeTestTurn({
      turn,
      opts: { onItemEvent, commentaryPayloadsEnabled: true },
    });
    await result.progress.drain();

    expect(result.commentaryPayloadsEnabled).toBe(true);
    expect(preambleVisible).toBe(false);
    expect(onItemEvent).not.toHaveBeenCalled();
  });

  it.each(["allow", "deny"] as const)(
    "forwards quiet queued model waits only when delivery is allowed (%s)",
    async (sendPolicy) => {
      const turn = createTurn({ sendPolicy });
      turn.queued.originatingChannel = "feishu";
      turn.queued.run.messageProvider = "feishu";
      turn.queued.run.verboseLevelOverride = "off";
      const onItemEvent = vi.fn(async () => false as const);
      const events = [
        {
          kind: "model-wait",
          itemId: "model-wait",
          phase: "update",
          progressText: "Waiting for the local model to respond",
          suppressDurableProgress: true,
        },
        { kind: "model-wait", itemId: "model-wait", phase: "end", suppressDurableProgress: true },
      ] as const;
      mockExecution(async (params) => {
        for (const event of events) {
          await params.opts?.onItemEvent?.(event);
        }
        await params.opts?.onItemEvent?.({ kind: "tool", name: "read", status: "running" });
      });

      const result = await executeTestTurn({ turn, opts: { onItemEvent } });
      await result.progress.drain();

      expect(onItemEvent).toHaveBeenCalledTimes(sendPolicy === "allow" ? 2 : 0);
      if (sendPolicy === "allow") {
        expect(onItemEvent).toHaveBeenNthCalledWith(1, events[0]);
        expect(onItemEvent).toHaveBeenNthCalledWith(2, events[1]);
      }
    },
  );

  it("keeps room-event progress, tool summaries, and typing silent", async () => {
    const turn = createTurn({
      queued: { ...createTurn().queued, currentInboundEventKind: "room_event" },
    });
    const typing = createMockTypingController();
    const callbacks = {
      onCompactionStart: vi.fn(async () => {}),
      onCompactionEnd: vi.fn(async () => {}),
      onReasoningEnd: vi.fn(async () => {}),
      onNarrationUpdate: vi.fn(async () => {}),
    };
    const onToolResult = vi.fn(async () => {});
    mockExecution(async (params) => {
      await params.typingSignals.signalRunStart();
      await params.opts?.onToolResult?.({ text: "private progress" });
      await params.opts?.onCompactionStart?.();
      await params.opts?.onCompactionEnd?.();
      await params.opts?.onReasoningEnd?.();
      await params.opts?.onNarrationUpdate?.({ text: "private narration" });
    });

    const result = await executeTestTurn({
      turn,
      defaults: {
        typing,
        typingMode: "instant",
        opts: {
          forceToolResultProgress: true,
          ...callbacks,
        },
      },
      onToolResult,
    });
    await result.progress.drain();

    expectNoCalls(
      typing.startTypingLoop,
      typing.startTypingOnText,
      onToolResult,
      ...Object.values(callbacks),
    );
  });

  it.each<[string, "on" | "off", GetReplyOptions, boolean | undefined, [boolean, boolean]]>([
    ["hidden at verbosity off", "off", {}, undefined, [false, false]],
    [
      "callback owns source-suppressed delivery",
      "on",
      {
        sourceReplyDeliveryMode: "message_tool_only",
        allowProgressCallbacksWhenSourceDeliverySuppressed: true,
      },
      true,
      [true, false],
    ],
    [
      "declined callback falls back once",
      "on",
      { forceToolResultProgress: true },
      false,
      [true, true],
    ],
    [
      "explicit suppression hides callbacks",
      "off",
      {
        forceToolResultProgress: true,
        suppressToolProgressMessages: true,
        allowToolLifecycleWhenProgressHidden: true,
      },
      false,
      [false, false],
    ],
  ])("queued fast auto progress: %s", async (_name, verboseLevel, opts, accepted, deliveries) => {
    const payload = {
      text: "💨Fast: auto-on",
      channelData: { openclawProgressKind: "fast-mode-auto" },
    } satisfies ReplyPayload;
    const onChannelToolResult = vi.fn(() => accepted);
    const onDurableToolResult = vi.fn(async () => {});
    const turn = sessionTurn(() => ({ sessionId: "session", updatedAt: 1, verboseLevel }));
    const { sourceReplyDeliveryMode, ...progressOpts } = opts;
    turn.queued.run.sourceReplyDeliveryMode = sourceReplyDeliveryMode;
    mockExecution(async (params) => {
      await params.opts?.onToolResult?.(payload);
    });
    const result = await executeTestTurn({
      turn,
      opts: { ...progressOpts, onToolResult: onChannelToolResult },
      onToolResult: onDurableToolResult,
    });
    await result.progress.drain();
    expect([onChannelToolResult.mock.calls, onDurableToolResult.mock.calls]).toEqual(
      deliveries.map((delivered) => (delivered ? [[payload]] : [])),
    );
  });

  it("keeps lifecycle-only progress separate from generic summaries", async () => {
    const onToolStart = vi.fn(async () => true);
    const hiddenCallbacks = {
      onItemEvent: vi.fn(async () => true),
      onCommandOutput: vi.fn(async () => true),
      onApprovalEvent: vi.fn(async () => true),
      onPatchSummary: vi.fn(async () => true),
    };
    const onChannelToolResult = vi.fn(async () => {});
    const onDurableToolResult = vi.fn(async () => {});
    const turn = createTurn();
    turn.queued.run.verboseLevelOverride = "off";
    mockExecution(async (params) => {
      expect([
        params.shouldEmitToolResult(),
        params.shouldEmitToolOutput(),
        await params.opts?.onToolStart?.({ name: "read", phase: "start" }),
        await params.opts?.onItemEvent?.({ kind: "tool", status: "blocked" }),
        await params.opts?.onCommandOutput?.({ name: "exec", phase: "end", exitCode: 0 }),
        await params.opts?.onApprovalEvent?.({ phase: "requested" }),
        await params.opts?.onPatchSummary?.({ phase: "end", modified: ["file.ts"] }),
      ]).toEqual([false, false, true, false, false, false, false]);
      await params.opts?.onToolResult?.({ text: "Generic summary" });
    });

    const result = await executeTestTurn({
      turn,
      opts: {
        allowToolLifecycleWhenProgressHidden: true,
        onToolStart,
        ...hiddenCallbacks,
        onToolResult: onChannelToolResult,
      },
      onToolResult: onDurableToolResult,
    });
    await result.progress.drain();

    expect(onToolStart).toHaveBeenCalledOnce();
    expectNoCalls(...Object.values(hiddenCallbacks), onChannelToolResult, onDurableToolResult);
  });
});

describe("executeFollowupTurn lifecycle", () => {
  it.each([
    { siblingReason: "rpc", cancelSurvivor: false },
    { siblingReason: "restart", cancelSurvivor: false },
    { siblingReason: "rpc", cancelSurvivor: true },
  ])(
    "isolates $siblingReason cancellation from runner defaults (cancel survivor: $cancelSurvivor)",
    async ({ siblingReason, cancelSurvivor }) => {
      const sibling = new AbortController();
      sibling.abort(
        siblingReason === "restart"
          ? createAgentRunRestartAbortError()
          : new Error("queued turn aborted: rpc"),
      );
      const survivor = new AbortController();
      const ownReason = new Error("survivor canceled");
      const turn = createTurn({
        operation: createMockReplyOperation({ abortSignal: survivor.signal }).replyOperation,
      });
      const entered = createDeferred();
      const release = createDeferred();
      const completed: AgentTurnExecutionResult = {
        runId: turn.runId,
        outcome: { kind: "rejected", payload: { text: "done" } },
      };
      state.execute.mockImplementation(async (params: AgentTurnParams) => {
        params.opts?.abortSignal?.throwIfAborted();
        entered.resolve();
        await release.promise;
        params.opts?.abortSignal?.throwIfAborted();
        return completed;
      });
      const pending = executeTestTurn({ turn, opts: { abortSignal: sibling.signal } });
      try {
        await expect(
          awaitGateBeforeSettlement(entered.promise, pending, "survivor did not enter execution"),
        ).resolves.toBeUndefined();
        if (cancelSurvivor) {
          survivor.abort(ownReason);
        }
        release.resolve();
        if (cancelSurvivor) {
          await expect(pending).rejects.toBe(ownReason);
        } else {
          await expect(pending).resolves.toMatchObject({ execution: completed });
        }
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    },
  );

  it("drains detached progress before the caller can project a final", async () => {
    const gate = createDeferred();
    const order: string[] = [];
    mockExecution((params) => {
      void params.opts?.onItemEvent?.({ progressText: "working" });
    });
    const result = await executeTestTurn({
      turn: createTurn(),
      opts: {
        onItemEvent: async () => {
          await gate.promise;
          order.push("progress");
        },
      },
    });
    const drain = result.progress.drain().then(() => order.push("drained"));
    await Promise.resolve();
    expect(order).toEqual([]);
    gate.resolve();
    await drain;
    expect(order).toEqual(["progress", "drained"]);
  });

  it("preserves detached progress delivery failures for the drain", async () => {
    const failure = new Error("progress delivery failed");
    let detachedProgress!: Promise<unknown>;
    mockExecution((params) => {
      detachedProgress = Promise.resolve(params.opts?.onItemEvent?.({ progressText: "working" }));
      void detachedProgress.catch(() => undefined);
    });
    const result = await executeTestTurn({
      turn: createTurn(),
      opts: {
        onItemEvent: async () => {
          throw failure;
        },
      },
    });

    await expect(detachedProgress).resolves.toBe(false);
    await expect(result.progress.drain()).rejects.toBe(failure);
  });

  it.each([
    ["required", "item", undefined, true, true],
    ["required", "none", false, false, false],
    ["result-required", "none", false, false, false],
    ["optional", "none", false, false, false],
    ["optional", "item", false, false, false],
    ["optional", "item", true, true, false],
    ["optional", "item", undefined, true, false],
    ["optional", "compaction", undefined, true, false],
  ] as const)(
    "settles %s failure after %s progress accepts %s (visible: %s, before start: %s)",
    async (expectation, progress, accepted, visible, beforeStart) => {
      const receipt: ReplyOperationRunState = {};
      const failure = new Error("execution failed after start");
      const { promise: progressBarrier, resolve: releaseProgress } = createDeferred();
      const { replyOperation: operation, failMock: fail } = createMockReplyOperation();
      const turn = createTurn({ operation });
      const onAdopted = vi.fn();
      turn.queued.turnAdoptionLifecycle = { onAdopted };
      turn.queued.replyOperationRunStates = [receipt];
      turn.queued.run.terminalReplyExpectation = expectation;
      let observedVisibility: boolean | undefined;
      let completedProgress = false;
      state.execute.mockImplementation(async (params: AgentTurnParams) => {
        if (!beforeStart) {
          markReplyOperationExecutionStarted(operation);
        }
        if (progress === "item") {
          void params.opts?.onItemEvent?.({ progressText: "working" });
        } else if (progress === "compaction") {
          void params.onCompactionNoticePayload?.({ text: "Context compacted." });
        }
        if (!beforeStart) {
          observedVisibility = await params.resolveVisibleReplyDelivery?.();
        }
        throw failure;
      });
      const pending = executeTestTurn({
        turn,
        opts: {
          onItemEvent: async () => {
            await progressBarrier;
            completedProgress = true;
            return accepted;
          },
        },
        onCompactionNoticePayload: async () => {
          await progressBarrier;
          completedProgress = true;
        },
      });
      await Promise.resolve();
      expect(completedProgress).toBe(false);
      releaseProgress();
      const result = await pending;

      expect(observedVisibility).toBe(beforeStart ? undefined : visible);
      expect(completedProgress).toBe(progress !== "none");
      expect(onAdopted).toHaveBeenCalledOnce();
      expect(state.execute).toHaveBeenCalledOnce();
      expect(result.execution.outcome).toMatchObject({
        kind: "rejected",
        payload:
          visible || expectation !== "optional"
            ? { isError: true, text: expect.not.stringContaining("NO_REPLY") }
            : { text: "" },
      });
      assert(result.execution.outcome.kind === "rejected");
      expect(getReplyPayloadMetadata(result.execution.outcome.payload)?.genericRunFailure).toBe(
        visible || expectation !== "optional" ? true : undefined,
      );
      expect(fail).toHaveBeenCalledWith("run_failed", failure);
      expect(receipt.agentTurnOwner).toBe(operation);
    },
  );

  it.each([true, false])(
    "preserves only observed work across the generic followup rejection: %s",
    async (meteredWorkStarted) => {
      const failure = new Error("execution failed");
      const { replyOperation: operation, failMock } = createMockReplyOperation();
      mockExecution((params) => {
        if (!params.goalUsage) {
          throw new Error("missing private settlement target");
        }
        observeCandidateGoalUsage(params.goalUsage, {
          cli: true,
          runtime: "cli",
          meteredWorkStarted,
        });
        throw failure;
      });
      const { execution } = await executeTestTurn({ turn: createTurn({ operation }) });
      expect(execution.outcome.kind).toBe("rejected");
      expect(
        "goalUsageUnavailable" in execution.outcome
          ? execution.outcome.goalUsageUnavailable
          : undefined,
      ).toBe(meteredWorkStarted ? true : undefined);
      expect(failMock).toHaveBeenCalledWith("run_failed", failure);
    },
  );

  it("waits for every pending task before propagating a drain failure", async () => {
    const failure = new Error("tool task failed");
    const { promise: slowBarrier, resolve: releaseSlowTask } = createDeferred();
    const order: string[] = [];
    mockExecution((params) => {
      const failedTask = Promise.reject(failure).finally(() => {
        params.pendingToolTasks.delete(failedTask);
      });
      const slowTask = slowBarrier
        .then(() => {
          order.push("slow-finished");
        })
        .finally(() => {
          params.pendingToolTasks.delete(slowTask);
        });
      params.pendingToolTasks.add(failedTask);
      params.pendingToolTasks.add(slowTask);
    });
    const result = await executeTestTurn({ turn: createTurn() });

    const drain = result.progress.drain();
    await Promise.resolve();
    releaseSlowTask();
    await expect(drain).rejects.toBe(failure);
    expect(order).toEqual(["slow-finished"]);
  });
});
