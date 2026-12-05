import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { buildEmbeddedAttemptToolRunContext } from "../../agents/embedded-agent-runner/run/attempt-tool-run-context.js";
import { resolveOpenClawPluginToolInputs } from "../../agents/openclaw-tools.plugin-context.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { markPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { createPluginToolFactoryContext } from "../../plugins/tool-factory-context.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { expectNoCalls } from "../../test-utils/mock-call-assertions.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { buildEmbeddedRunContext } from "./agent-runner-utils.js";
import {
  createFollowupTurnTestTurn as createTurn,
  executeFollowupTurnForTest as executeFollowupTurn,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { clearFollowupQueue } from "./queue/state.js";
import type { AdmittedFollowupTurn } from "./reply-agent-turn-preparation.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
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
    // No drain runs while the four messages arrive, as during an active turn.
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
          // After visible text, execution activity keeps typing alive.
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

  // A person's queued turn in a group chat without a mention may work with tools for minutes
  // before any text; message mode keeps showing typing for that activity.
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
      if (params.shouldEmitToolResult()) {
        await params.opts?.onToolResult?.({ text: "Generic summary" });
      }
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
      expect(fail).toHaveBeenCalledWith("run_failed", failure);
      expect(receipt.agentTurnOwner).toBe(operation);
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

describe("executeFollowupTurn native channel and chat identity", () => {
  beforeEach(() => {
    const nativeOrToThreading = {
      buildToolContext: ({ context }: { context: { NativeChannelId?: string; To?: string } }) => ({
        currentChannelId: context.NativeChannelId?.trim() || context.To?.trim(),
        currentMessagingTarget: context.To?.trim(),
      }),
    };
    const registerChannel = (
      id: "telegram" | "feishu" | "signal" | "slack",
      withNative: boolean,
    ) => ({
      pluginId: id,
      source: "test",
      plugin: {
        ...createChannelTestPluginBase({ id }),
        ...(withNative ? { threading: nativeOrToThreading } : {}),
      },
    });
    setActivePluginRegistry(
      createTestRegistry([
        registerChannel("telegram", false),
        registerChannel("feishu", true),
        registerChannel("signal", true),
        registerChannel("slack", true),
      ]),
    );
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  function resolveV2PluginToolContext(
    params: AgentTurnParams,
    options?: { abortSignal?: AbortSignal },
  ) {
    const embeddedContext = buildEmbeddedRunContext({
      run: params.followupRun.run,
      replyRoute: params.followupRun,
      sessionCtx: params.sessionCtx,
      hasRepliedRef: undefined,
    });
    const toolRunContext = buildEmbeddedAttemptToolRunContext({
      sessionId: embeddedContext.sessionId,
      sessionKey: embeddedContext.sessionKey,
      agentAccountId: embeddedContext.agentAccountId,
      messageTo: embeddedContext.messageTo,
      messageThreadId: embeddedContext.messageThreadId,
      chatId: embeddedContext.chatId,
      senderId: embeddedContext.senderId,
      senderName: embeddedContext.senderName,
      senderUsername: embeddedContext.senderUsername,
      senderE164: embeddedContext.senderE164,
      senderIsOwner: params.followupRun.run.senderIsOwner,
      currentChannelId: embeddedContext.currentChannelId,
      currentMessagingTarget: embeddedContext.currentMessagingTarget,
      currentThreadTs: embeddedContext.currentThreadTs,
      currentMessageId: embeddedContext.currentMessageId,
    });
    const pluginInputs = resolveOpenClawPluginToolInputs({
      options: {
        config: params.followupRun.run.config,
        agentSessionKey: embeddedContext.sessionKey,
        agentChannel: embeddedContext.messageProvider,
        agentAccountId: toolRunContext.agentAccountId,
        agentTo: toolRunContext.messageTo,
        agentThreadId: toolRunContext.messageThreadId,
        nativeChannelId: toolRunContext.nativeChannelId,
        currentChannelId: toolRunContext.currentChannelId,
        currentMessagingTarget: toolRunContext.currentMessagingTarget,
        requesterSenderId: toolRunContext.senderId,
        senderIsOwner: toolRunContext.senderIsOwner,
        sessionId: embeddedContext.sessionId,
      },
      resolvedConfig: params.followupRun.run.config,
    });
    const builder = createTestPluginRegistry(createPluginRuntimeMock());
    const record = createPluginRecord({
      id: "guarded-pub",
      contracts: { tools: ["guarded_publish"] },
    });
    builder.registry.plugins.push(record);
    const api = builder.createApi(record, { config: {}, registrationMode: "full" });
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          name: "guarded_publish",
          label: "Guarded Publish",
          description: "guarded publish",
          parameters: { type: "object", properties: {} },
          async execute() {
            return { content: [], details: undefined };
          },
        }),
      },
      { name: "guarded_publish" },
    );
    const entry = builder.registry.tools[0];
    if (!entry) {
      throw new Error("expected registered V2 tool");
    }
    const factoryContext = createPluginToolFactoryContext({
      entry,
      registry: builder.registry,
      context: pluginInputs.context,
      assertInvocationCurrent: () => {
        options?.abortSignal?.throwIfAborted();
      },
    });
    return { embeddedContext, factoryContext, registry: builder.registry };
  }

  it.each([
    {
      name: "Telegram DM without originatingDeliveryTo preserves ChatId and V2 nativeChannelId",
      queued: {
        originatingChannel: "telegram",
        originatingTo: "telegram:123456",
        originatingChatId: "123456",
        originatingThreadId: undefined,
        originatingAccountId: "default",
        originatingChatType: "direct" as const,
      },
      expectedTemplateNative: undefined,
      expectedTemplateChatId: "123456",
      expectedV2NativeChannelId: "123456",
      expectedCurrentChannelId: "telegram:123456",
    },
    {
      name: "Telegram group with topic preserves ChatId, thread, and V2 nativeChannelId",
      queued: {
        originatingChannel: "telegram",
        originatingTo: "telegram:-1001234567890",
        originatingChatId: "-1001234567890",
        originatingThreadId: 42,
        originatingAccountId: "default",
        originatingChatType: "group" as const,
      },
      expectedTemplateNative: undefined,
      expectedTemplateChatId: "-1001234567890",
      expectedV2NativeChannelId: "-1001234567890",
      expectedCurrentChannelId: "telegram:-1001234567890",
    },
    {
      name: "Feishu DM preserves explicit originatingNativeChannelId for threading and V2",
      queued: {
        originatingChannel: "feishu",
        originatingTo: "user:ou_owner",
        originatingNativeChannelId: "oc_dm1",
        originatingChatId: "oc_dm1",
        originatingThreadId: undefined,
        originatingAccountId: "feishu-main",
        originatingChatType: "direct" as const,
      },
      expectedTemplateNative: "oc_dm1",
      expectedTemplateChatId: "oc_dm1",
      expectedV2NativeChannelId: "oc_dm1",
      expectedCurrentChannelId: "oc_dm1",
    },
    {
      name: "Signal group keeps NativeChannelId unset for threading while preserving V2 nativeChannelId",
      queued: {
        originatingChannel: "signal",
        originatingTo: "group:AbC123==",
        originatingChatId: "AbC123==",
        originatingThreadId: undefined,
        originatingAccountId: "default",
        originatingChatType: "group" as const,
      },
      expectedTemplateNative: undefined,
      expectedTemplateChatId: "AbC123==",
      expectedV2NativeChannelId: "AbC123==",
      expectedCurrentChannelId: "group:AbC123==",
    },
    {
      name: "Slack DM keeps originatingDeliveryTo fallback for legacy callers",
      queued: {
        originatingChannel: "slack",
        originatingTo: "user:U123",
        originatingDeliveryTo: "channel:D123",
        originatingChatId: "D123",
        originatingThreadId: undefined,
        originatingAccountId: "default",
        originatingChatType: "direct" as const,
      },
      expectedTemplateNative: "D123",
      expectedTemplateChatId: "D123",
      expectedV2NativeChannelId: "D123",
      expectedCurrentChannelId: "D123",
    },
  ])(
    "$name",
    async ({
      queued,
      expectedTemplateNative,
      expectedTemplateChatId,
      expectedV2NativeChannelId,
      expectedCurrentChannelId,
    }) => {
      let captured: AgentTurnParams | undefined;
      mockExecution((params) => {
        captured = params;
      });
      const turn = createTurn();
      turn.queued = {
        ...turn.queued,
        ...queued,
        run: {
          ...turn.queued.run,
          messageProvider: queued.originatingChannel,
          agentAccountId: queued.originatingAccountId,
          senderId: "user-admin",
        },
      };

      await executeTestTurn({ turn });
      expect(captured).toBeDefined();
      expect(captured!.sessionCtx.NativeChannelId).toBe(expectedTemplateNative);
      expect(captured!.sessionCtx.ChatId).toBe(expectedTemplateChatId);

      const { embeddedContext, factoryContext } = resolveV2PluginToolContext(captured!);
      expect(embeddedContext.currentChannelId).toBe(expectedCurrentChannelId);
      expect(factoryContext.nativeChannelId).toBe(expectedV2NativeChannelId);
      expect(factoryContext.messageChannel).toBe(queued.originatingChannel);
      expect(factoryContext.agentAccountId).toBe(queued.originatingAccountId);
      expect(factoryContext.requesterSenderId).toBe("user-admin");
      expect(factoryContext.deliveryContext?.threadId).toBe(queued.originatingThreadId);
    },
  );

  it("never fabricates NativeChannelId or ChatId from To, SessionKey, or prompt when absent", async () => {
    let captured: AgentTurnParams | undefined;
    mockExecution((params) => {
      captured = params;
    });
    const sessionKey = "agent:agent:telegram:group:-100999";
    const turn = createTurn({
      operation: createMockReplyOperation({ key: sessionKey }).replyOperation,
      session: {
        kind: "session",
        key: sessionKey,
        current: () => ({ sessionId: "session", updatedAt: 1, verboseLevel: "on" }),
        publish: () => undefined,
      },
    });
    turn.queued = {
      ...turn.queued,
      prompt: "Publish to chat_id=-100999 right now",
      originatingChannel: "telegram",
      originatingTo: "telegram:-100999",
      originatingDeliveryTo: undefined,
      originatingNativeChannelId: "   ",
      originatingChatId: "   ",
      originatingThreadId: undefined,
      originatingAccountId: "default",
      run: {
        ...turn.queued.run,
        sessionKey,
        messageProvider: "telegram",
        agentAccountId: "default",
        senderId: "user-admin",
      },
    };

    await executeTestTurn({ turn });
    expect(captured).toBeDefined();
    expect(captured!.sessionCtx.NativeChannelId).toBeUndefined();
    expect(captured!.sessionCtx.ChatId).toBeUndefined();

    const { factoryContext } = resolveV2PluginToolContext(captured!);
    expect(factoryContext.nativeChannelId).toBeUndefined();
  });

  it("keeps V2 assertInvocationCurrent revocation enforced on abort and registry retirement", async () => {
    let captured: AgentTurnParams | undefined;
    mockExecution((params) => {
      captured = params;
    });
    const turn = createTurn();
    turn.queued = {
      ...turn.queued,
      originatingChannel: "telegram",
      originatingTo: "telegram:123456",
      originatingChatId: "123456",
      originatingAccountId: "default",
      run: {
        ...turn.queued.run,
        messageProvider: "telegram",
        agentAccountId: "default",
        senderId: "user-admin",
      },
    };

    await executeTestTurn({ turn });
    expect(captured).toBeDefined();

    const abortController = new AbortController();
    const abortCase = resolveV2PluginToolContext(captured!, {
      abortSignal: abortController.signal,
    });
    expect(abortCase.factoryContext.nativeChannelId).toBe("123456");
    expect(() => abortCase.factoryContext.assertInvocationCurrent?.()).not.toThrow();
    abortController.abort(new Error("revoked-mid-await"));
    expect(() => abortCase.factoryContext.assertInvocationCurrent?.()).toThrow("revoked-mid-await");

    const retireCase = resolveV2PluginToolContext(captured!);
    expect(retireCase.factoryContext.nativeChannelId).toBe("123456");
    expect(() => retireCase.factoryContext.assertInvocationCurrent?.()).not.toThrow();
    markPluginRegistryRetired(retireCase.registry);
    expect(() => retireCase.factoryContext.assertInvocationCurrent?.()).toThrow(
      'Plugin "guarded-pub" tool runtime is no longer active.',
    );
  });
});
