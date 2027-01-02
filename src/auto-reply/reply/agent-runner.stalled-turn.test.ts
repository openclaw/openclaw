import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
import * as codeModeState from "../../agents/code-mode-state.js";
import {
  createCatalogCodeModeHarness,
  pluginToolWithExecute,
  resetCodeModeTestState,
} from "../../agents/code-mode.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { createChatSendLateFollowupDisposition } from "../../gateway/server-methods/chat-send-late-followup.js";
import { createChatSendLateReplyFinalizer } from "../../gateway/server-methods/chat-send-source-finalization.js";
import * as transcriptInject from "../../gateway/server-methods/chat-transcript-inject.js";
import { createGatewayRequestContext } from "../../gateway/server-request-context.js";
import { makeContextParams } from "../../gateway/server-request-context.test-support.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import { createReplyOperation, type ReplyOperation } from "../../sessions/session-controller.js";
import { readSessionWatchdogFailure } from "../../sessions/session-controller.watchdog-error.js";
import { SESSION_WATCHDOG_QUIET_TOOL_MS } from "../../sessions/session-controller.watchdog-state.js";
import { resetSessionControllerStateForTest } from "../../sessions/session-lifecycle-admission.test-support.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import type { TemplateContext } from "../templating.js";
import type * as AgentRunnerExecution from "./agent-runner-execution.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import {
  enqueueFollowupRun,
  getFollowupQueueDepth,
  type FollowupRun,
  type QueueSettings,
} from "./queue.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { admitReplyTurn } from "./reply-turn-admission.js";
import {
  isReplyOperationStalledBeforeOutput,
  resolveStalledTurnNoticeText,
  STALLED_TURN_GUIDANCE,
} from "./stalled-turn-recovery.js";
import { createReplyParams } from "./test-helpers.js";

afterEach(() => clearRuntimeConfigSnapshot());

const mocks = vi.hoisted(() => ({
  executeAgentTurn: vi.fn(),
  drainedRuns: vi.fn(async (_run: FollowupRun) => {}),
  executeFollowups: false,
  routeReply: vi.fn(async (..._args: unknown[]) => ({ ok: true, delivered: true })),
  followupSettled: () => {},
}));
const executeAgentTurnMock = mocks.executeAgentTurn;
const drainedRuns = mocks.drainedRuns;
let executionStarted = createDeferred();

// mock-isolation: Stalled-turn cases replace the memory-flush boundary.
vi.mock("./agent-runner-memory.js", () => ({
  runMemoryFlushIfNeeded: async () => ({ sessionEntry: undefined, outcome: "skipped" }),
}));

vi.mock("./agent-runner-execution.js", async () => ({
  ...(await vi.importActual<typeof AgentRunnerExecution>("./agent-runner-execution.js")),
  executeAgentTurn: (...args: unknown[]) => mocks.executeAgentTurn(...args),
}));

// mock-isolation: Stalled-turn cases wrap the follow-up runner's sole exported entry point.
vi.mock("./followup-runner.js", async (importOriginal) => {
  const { createFollowupRunner } = await importOriginal<typeof import("./followup-runner.js")>();
  return {
    createFollowupRunner: (...args: Parameters<typeof createFollowupRunner>) => {
      const runFollowup = createFollowupRunner(...args);
      return async (queued: FollowupRun) => {
        await mocks.drainedRuns(queued);
        if (mocks.executeFollowups) {
          try {
            await runFollowup(queued);
          } finally {
            mocks.followupSettled();
          }
        }
      };
    },
  };
});

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: (channel: string | undefined) => channel === "telegram",
  routeReply: (...args: unknown[]) => mocks.routeReply(...args),
}));

type StalledRun = {
  operation: ReplyOperation;
  run: Promise<unknown>;
  runState: ReplyOperationRunState;
  recorder: ReturnType<typeof createUserTurnTranscriptRecorder>;
  transcriptTarget: ReturnType<typeof createSqliteTranscriptTarget>;
};

const queueKey = "agent:main:telegram:direct:stalled";
const STALLED_NOTICE =
  "⚠️ This turn was interrupted because it stopped making progress. Please try again.";
const TIMED_OUT_NOTICE =
  "⚠️ The request took too long. Check the conversation for any completed work before trying again.";
const settings: QueueSettings = { mode: "followup", debounceMs: 0 };

async function createStalledRun(
  options: {
    operatorAuthority?: AdmittedRunOperatorAuthority;
    queuedFollowupReplyDisposition?: FollowupRun["queuedFollowupReplyDisposition"];
    originatingChannel?: string;
    skillLibraryAuthoring?: FollowupRun["run"]["skillLibraryAuthoring"];
    sourceReplyDeliveryMode?: FollowupRun["run"]["sourceReplyDeliveryMode"];
    onObservedReplyDelivery?: () => Promise<void> | void;
  } = {},
): Promise<StalledRun> {
  const followupRun = createTestFollowupRun({
    sessionId: "stalled-session",
    sessionKey: queueKey,
    messageProvider: "telegram",
    senderId: "traveler",
  });
  followupRun.originatingChannel = options.originatingChannel ?? "telegram";
  followupRun.originatingTo = options.originatingChannel ? undefined : "12345";
  followupRun.operatorAuthority = options.operatorAuthority;
  followupRun.queuedFollowupReplyDisposition = options.queuedFollowupReplyDisposition;
  followupRun.run.skillLibraryAuthoring = options.skillLibraryAuthoring;
  followupRun.run.sourceReplyDeliveryMode = options.sourceReplyDeliveryMode;
  followupRun.images = [{ type: "image", data: "aW1n", mimeType: "image/png" }];
  followupRun.transcriptPrompt = "what is good at the hotel restaurant?";
  const transcriptTarget = createSqliteTranscriptTarget({
    dir: followupRun.run.workspaceDir,
    sessionId: "stalled-session",
    sessionKey: queueKey,
  });
  const sessionEntry = { sessionId: transcriptTarget.sessionId, updatedAt: 1 };
  followupRun.run.config = { session: { store: transcriptTarget.storePath } };
  setRuntimeConfigSnapshot(followupRun.run.config);
  await replaceSessionEntry(transcriptTarget, sessionEntry);
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: followupRun.transcriptPrompt },
    target: transcriptTarget,
  });
  followupRun.userTurnTranscriptRecorder = recorder;
  const admitted = await admitReplyTurn({
    ...transcriptTarget,
    kind: "visible",
    resetTriggered: false,
  });
  if (admitted.status !== "owned") {
    throw new Error("The stalled-turn fixture could not admit its session");
  }
  const operation = admitted.operation;
  operation.setPhase("running");
  const runState: ReplyOperationRunState = {};
  const run = runReplyAgent(
    createReplyParams(followupRun, {
      commandBody: "what is good at the hotel restaurant?",
      queueKey,
      sessionKey: queueKey,
      storePath: transcriptTarget.storePath,
      sessionEntry,
      sessionStore: { [queueKey]: sessionEntry },
      resolvedQueue: settings,
      replyOperation: operation,
      opts: {
        [REPLY_OPERATION_RUN_STATE]: runState,
        onObservedReplyDelivery: options.onObservedReplyDelivery,
      },
      sessionCtx: {
        Provider: "telegram",
        OriginatingChannel: "telegram",
        OriginatingTo: "12345",
        ChatType: "direct",
        MessageSid: "msg-stalled",
      } as unknown as TemplateContext,
      defaultModel: "anthropic/claude",
      typingMode: "instant",
    }),
  );
  return { operation, run, runState, recorder, transcriptTarget };
}

async function stallBeforeOutput(stalled: StalledRun) {
  await awaitGateBeforeSettlement(
    executionStarted.promise,
    stalled.run,
    "The admitted turn settled before execution",
  );
  expect(executeAgentTurnMock).toHaveBeenCalledOnce();
  expect(stalled.operation.abortForStall()).toBe(true);
}

async function settleStalledOwner(stalled: StalledRun) {
  await stalled.run;
  stalled.operation.complete();
  await stalled.operation.ownerSettlement;
}

async function expectTranscriptOnlyRecovery(
  stalled: StalledRun,
  recovery: FollowupRun | undefined,
) {
  expect(recovery).toMatchObject({
    stalledTurnRecovery: true,
    run: { suppressNextUserMessagePersistence: true, sessionKey: queueKey },
  });
  for (const key of ["transcriptPrompt", "images", "abortSignal"] as const) {
    expect(recovery?.[key], key).toBeUndefined();
  }
  expect(stalled.recorder.hasPersisted()).toBe(true);
  expect(await readTranscriptMessages(stalled.transcriptTarget)).toEqual([
    expect.objectContaining({ content: "what is good at the hotel restaurant?" }),
  ]);
  expect(getFollowupQueueDepth(queueKey)).toBe(0);
}

function createQueuedRequest(
  stalled: StalledRun,
  from: { senderId: string; to: string },
): FollowupRun {
  const queued = createTestFollowupRun({
    sessionId: "stalled-session",
    sessionKey: queueKey,
    messageProvider: "telegram",
    terminalReplyExpectation: "required",
    senderId: from.senderId,
    config: { session: { store: stalled.transcriptTarget.storePath } },
  });
  queued.originatingChannel = "telegram";
  queued.originatingTo = from.to;
  queued.prompt = "answer already";
  queued.messageId = "msg-followup";
  return queued;
}

describe("runReplyAgent stalled turn continuation", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    clearSessionQueues([queueKey], "reset");
    resetSessionControllerStateForTest();
    drainedRuns.mockReset();
    mocks.executeFollowups = false;
    executionStarted = createDeferred();
    mocks.routeReply.mockClear();
    mocks.followupSettled = () => {};
    executeAgentTurnMock
      .mockReset()
      .mockImplementation(async (params: { replyOperation: { abortSignal: AbortSignal } }) => {
        executionStarted.resolve();
        await new Promise<void>((resolve) => {
          params.replyOperation.abortSignal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        return { runId: "stalled-run", outcome: { kind: "aborted", reason: "user" } };
      });
  });

  afterEach(async () => {
    clearSessionQueues([queueKey], "reset");
    resetSessionControllerStateForTest();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
  });

  it.each([
    { mode: "automatic", message: "settlement failed", delivered: true },
    { mode: "automatic", message: "database is locked", delivered: true },
    { mode: "message_tool_only", message: "settlement failed", delivered: true },
    { mode: "automatic", message: "settlement failed", delivered: false },
    { mode: "message_tool_only", message: "settlement failed", delivered: false },
  ] as const)(
    "sends a failure notice after a late error only without a delivered answer ($mode, $message, delivered=$delivered)",
    async ({ mode, message, delivered }) => {
      const onObservedReplyDelivery = vi.fn();
      const error = new Error(message);
      executeAgentTurnMock.mockImplementationOnce(
        async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          if (delivered) {
            replyOperation?.markSourceReplyDelivered();
          }
          throw error;
        },
      );
      const stalled = await createStalledRun({
        sourceReplyDeliveryMode: mode,
        onObservedReplyDelivery,
      });
      const reply = await stalled.run;
      if (delivered) {
        expect(reply).toBeUndefined();
      } else {
        expect(reply).toMatchObject({ isError: true });
      }
      expect(onObservedReplyDelivery).toHaveBeenCalledTimes(delivered ? 1 : 0);
      expect(stalled.operation.result).toEqual({
        kind: "failed",
        code: "run_failed",
        cause: error,
      });
      await settleStalledOwner(stalled);
    },
  );

  it("finishes a late error after a delivered answer when the delivery callback fails", async () => {
    executeAgentTurnMock.mockImplementationOnce(
      async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
        replyOperation?.markSourceReplyDelivered();
        throw new Error("settlement failed");
      },
    );
    const onObservedReplyDelivery = vi.fn(async () => {
      throw new Error("progress card failed");
    });
    const stalled = await createStalledRun({
      sourceReplyDeliveryMode: "automatic",
      onObservedReplyDelivery,
    });
    expect(await stalled.run).toBeUndefined();
    expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
    await settleStalledOwner(stalled);
  });

  it("settles a real Code Mode bridge that never replies at the quiet-tool bound and drains newer input", async ({
    signal,
  }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    using _ = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const waitForSettlement = codeModeState.waitForPendingBridgeSettlement;
    using settlementWait = vi.spyOn(codeModeState, "waitForPendingBridgeSettlement");
    const bridgeAwaited = createTestCheckpoint();
    const toolSettled = createDeferred<unknown>();
    const bridge = pluginToolWithExecute(
      "never_reply",
      "Never replies",
      async () => await new Promise<never>(() => {}),
    );
    executeAgentTurnMock.mockImplementationOnce(
      async ({ replyOperation }: { replyOperation: ReplyOperation }) => {
        settlementWait.mockImplementation((...args) => {
          const settled = waitForSettlement(...args);
          const pendingTools = readSessionWatchdogFailure(
            replyOperation.watchdog.describeStop().error,
          )?.pendingTools;
          if (pendingTools?.some((tool) => tool.toolName === "exec" && tool.awaiting?.length)) {
            bridgeAwaited.resolve();
          }
          return settled;
        });
        const harness = createCatalogCodeModeHarness([bridge], {
          codeMode: { executor: "node" },
          abortSignal: replyOperation.abortSignal,
        });
        const watchdogAttempt = replyOperation.watchdog.attachAttempt({
          assertCurrent: () => replyOperation.abortSignal.throwIfAborted(),
        });
        const tool = wrapToolWithBeforeToolCallHook(harness.tools[0]!, {
          ...harness.ctx,
          watchdogAttempt,
        });
        try {
          const result = await tool.execute(
            "never-reply-call",
            {
              code: "return await never_reply({});",
              awaitResults: true,
            },
            replyOperation.abortSignal,
          );
          toolSettled.resolve(result);
          return { runId: "stalled-run", outcome: { kind: "aborted", reason: "user" } };
        } finally {
          watchdogAttempt.close();
        }
      },
    );
    try {
      const stalled = await createStalledRun();
      await bridgeAwaited.waitBefore(
        stalled.run,
        "Code Mode settled before it waited for the bridge",
        signal,
      );
      const startedAt = Date.now();
      const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
      expect(enqueueFollowupRun(queueKey, queued, settings, "message-id", drainedRuns, false)).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(SESSION_WATCHDOG_QUIET_TOOL_MS - 1);
      await stalled.operation.watchdog.tick();
      expect(stalled.operation.result).toBeNull();
      expect(drainedRuns).not.toHaveBeenCalled();

      vi.setSystemTime(startedAt + SESSION_WATCHDOG_QUIET_TOOL_MS);
      await stalled.operation.watchdog.tick();
      expect(stalled.operation.result).toEqual({ kind: "failed", code: "run_stalled" });
      expect(await toolSettled.promise).toMatchObject({
        details: { status: "failed", code: "aborted" },
      });
      expect(isReplyOperationStalledBeforeOutput(stalled.operation)).toBe(true);
      expect(stalled.runState.continueStalledTurn?.()).toBe(true);
      await settleStalledOwner(stalled);
      await vi.waitFor(() => expect(drainedRuns).toHaveBeenCalledExactlyOnceWith(queued));
      expect(getFollowupQueueDepth(queueKey)).toBe(0);
    } finally {
      await resetCodeModeTestState();
      vi.useRealTimers();
    }
  });

  it("queues one transcript-only recovery without transferring personal authoring authority", async () => {
    const stalled = await createStalledRun({
      skillLibraryAuthoring: {
        target: "personal",
        defaultTarget: "workspace",
        multipleProfiles: true,
        bind: () => {
          throw new Error("Personal authoring cannot move to a replacement run.");
        },
        invoke: vi.fn(),
      },
    });
    await stallBeforeOutput(stalled);

    expect(stalled.runState.continueStalledTurn?.()).toBe(true);
    expect(getFollowupQueueDepth(queueKey)).toBe(1);
    expect(drainedRuns).not.toHaveBeenCalled();

    await settleStalledOwner(stalled);
    await vi.waitFor(() => expect(drainedRuns).toHaveBeenCalledOnce());
    const recovery = drainedRuns.mock.calls[0]?.[0];
    expect(recovery?.prompt).toContain(STALLED_TURN_GUIDANCE);
    await expectTranscriptOnlyRecovery(stalled, recovery);
    expect(recovery?.disableTools).toBeUndefined();
    const authoring = recovery?.run.skillLibraryAuthoring;
    expect(authoring?.defaultTarget).toBe("personal");
    expect(() => authoring?.bind({} as never)).not.toThrow();
    await expect(authoring?.invoke({ action: "list" })).rejects.toMatchObject({
      code: "AUTHORITY_EXPIRED",
    });
  });

  it("leaves rate-limited turns with a notice and drains newer input without stall guidance", async () => {
    const stalled = await createStalledRun();
    const attempt = stalled.operation.watchdog.attachAttempt({ assertCurrent() {} });
    attempt.beginWait({
      kind: "retry",
      deadlineAtMs: Date.now() + 60_000,
      rateLimitStopMessage: "Rate-limit recovery stopped after 9 automatic retries.",
      isCurrent: () => true,
    });
    await stallBeforeOutput(stalled);

    expect(stalled.runState.continueStalledTurn?.()).toBe(false);
    expect(getFollowupQueueDepth(queueKey)).toBe(0);
    expect(drainedRuns).not.toHaveBeenCalled();
    expect(isReplyOperationStalledBeforeOutput(stalled.operation)).toBe(true);
    expect(resolveStalledTurnNoticeText(stalled.operation)).toBe(
      "⚠️ This turn was stopped while the model provider was rate-limiting requests. Please try again in a few minutes.",
    );

    const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
    expect(enqueueFollowupRun(queueKey, queued, settings, "message-id", drainedRuns, false)).toBe(
      true,
    );
    expect(stalled.runState.continueStalledTurn?.()).toBe(false);
    expect(getFollowupQueueDepth(queueKey)).toBe(1);
    expect(queued.stalledTurnRecovery).toBeUndefined();
    expect(queued.currentInboundContext).toBeUndefined();

    await settleStalledOwner(stalled);
    await vi.waitFor(() => expect(drainedRuns).toHaveBeenCalledExactlyOnceWith(queued));
    expect(getFollowupQueueDepth(queueKey)).toBe(0);
  });

  it.each(["followup", "collect"] as const)(
    "sends one last-resort notice when the claimed %s request also stalls",
    async (mode) => {
      mocks.executeFollowups = true;
      const settled = createDeferred();
      mocks.followupSettled = settled.resolve;
      const stalled = await createStalledRun();
      const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
      queued.messageId = "msg-double-stall-" + mode;
      expect(
        enqueueFollowupRun(queueKey, queued, { ...settings, mode }, "message-id", undefined, false),
      ).toBe(true);
      await stallBeforeOutput(stalled);
      executeAgentTurnMock.mockImplementationOnce(async ({ replyOperation }) => {
        replyOperation.abortForStall();
        return { runId: "recovery-run", outcome: { kind: "aborted", reason: "user" } };
      });

      expect(stalled.runState.continueStalledTurn?.()).toBe(true);
      expect(queued.currentInboundContext?.fragments).toContainEqual({
        kind: "runtime-instruction",
        text: expect.stringContaining(STALLED_TURN_GUIDANCE),
      });
      await settleStalledOwner(stalled);
      await settled.promise;
      expect(drainedRuns).toHaveBeenCalledExactlyOnceWith(queued);

      expect(mocks.routeReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          channel: "telegram",
          to: "12345",
          payload: expect.objectContaining({
            text: "⚠️ This turn was interrupted because it stopped making progress. Please try again.",
            isError: true,
          }),
        }),
      );
      expect(executeAgentTurnMock).toHaveBeenCalledTimes(2);
    },
  );

  it("never hands the stalled request past another sender's earlier queued request", async () => {
    const stalled = await createStalledRun();
    const queued = createQueuedRequest(stalled, { senderId: "bystander", to: "67890" });
    const sameSenderLater = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
    sameSenderLater.messageId = "msg-later";
    for (const run of [queued, sameSenderLater]) {
      expect(enqueueFollowupRun(queueKey, run, settings, "message-id", drainedRuns, false)).toBe(
        true,
      );
    }
    await stallBeforeOutput(stalled);

    expect(stalled.runState.continueStalledTurn?.()).toBe(true);
    expect(queued.currentInboundContext).toBeUndefined();
    expect(sameSenderLater.currentInboundContext).toBeUndefined();

    await settleStalledOwner(stalled);
    await vi.waitFor(() => expect(drainedRuns).toHaveBeenCalledTimes(3));
    const [recovery, next, last] = drainedRuns.mock.calls.map(([run]) => run);
    expect(recovery).toMatchObject({
      stalledTurnRecovery: true,
      originatingTo: "12345",
      run: { senderId: "traveler" },
    });
    await expectTranscriptOnlyRecovery(stalled, recovery);
    expect(next).toBe(queued);
    expect(last).toBe(sameSenderLater);
  });

  it("queues node-loss recovery once ahead of newer input without absorbing that input", async () => {
    const drained = createDeferred();
    drainedRuns.mockImplementation(async () => {
      if (drainedRuns.mock.calls.length === 2) {
        drained.resolve();
      }
    });
    const interrupted = await createStalledRun();
    const queued = createQueuedRequest(interrupted, { senderId: "traveler", to: "12345" });
    expect(enqueueFollowupRun(queueKey, queued, settings, "message-id", drainedRuns, false)).toBe(
      true,
    );
    await awaitGateBeforeSettlement(
      executionStarted.promise,
      interrupted.run,
      "The admitted turn settled before execution",
    );
    const guidance = `${new WorkerNodeLostError().message} Continue the interrupted request from the transcript.`;
    const otherIngress = createReplyOperation({
      sessionId: "other-ingress",
      sessionKey: "agent:main:telegram:direct:other",
      resetTriggered: false,
    });
    try {
      expect(interrupted.runState.continueStalledTurn?.(guidance, otherIngress)).toBe(false);
      expect(getFollowupQueueDepth(queueKey)).toBe(1);
    } finally {
      otherIngress.complete();
    }
    expect(interrupted.runState.continueStalledTurn?.(guidance)).toBe(true);
    expect(interrupted.runState.continueStalledTurn?.(guidance)).toBe(false);
    expect(queued.currentInboundContext).toBeUndefined();
    expect(queued.stalledTurnRecovery).toBeUndefined();

    expect(interrupted.operation.abortForStall()).toBe(true);
    await settleStalledOwner(interrupted);
    await drained.promise;
    const [recovery, newer] = drainedRuns.mock.calls.map(([run]) => run);
    expect(recovery).toMatchObject({ stalledTurnRecovery: true, transcriptPrompt: undefined });
    expect(recovery?.prompt).toContain(guidance);
    expect(newer).toBe(queued);
    expect(getFollowupQueueDepth(queueKey)).toBe(0);
  });

  it.each([
    {
      name: "stalls",
      stop: (operation: ReplyOperation) => operation.abortForStall(),
      saved: ["Half an answer", STALLED_NOTICE],
      errorMessage: STALLED_NOTICE,
    },
    {
      name: "stalls with rejected CLI output",
      stop: (operation: ReplyOperation) => operation.abortForStall(),
      partialRejected: true,
      saved: [STALLED_NOTICE],
      errorMessage: STALLED_NOTICE,
    },
    {
      name: "stalls after the session store changes",
      stop: (operation: ReplyOperation) => operation.abortForStall(),
      switchStore: true,
      saved: [],
      errorMessage: `${STALLED_NOTICE} Stopped, but a reply could not be saved to history. Copy any visible text before leaving this chat.`,
    },
    {
      name: "stalls while the disk is full",
      stop: (operation: ReplyOperation) => operation.abortForStall(),
      diskFull: true,
      saved: ["Half an answer", STALLED_NOTICE],
      errorMessage: STALLED_NOTICE,
    },
    {
      name: "runs out of time",
      stop: async (operation: ReplyOperation) => {
        operation.watchdog.attachAttempt({ assertCurrent() {} }).setExecutionDeadline(Date.now());
        await operation.watchdog.tick();
        expect(operation.recoveryClassification).toBe("execution_deadline");
      },
      saved: ["Half an answer", TIMED_OUT_NOTICE],
      errorMessage: TIMED_OUT_NOTICE,
    },
  ])(
    "sends one Web UI notice and keeps only what belongs in history when the recovery $name",
    async (testCase) => {
      mocks.executeFollowups = true;
      const settled = createDeferred();
      mocks.followupSettled = settled.resolve;
      const context = createGatewayRequestContext(makeContextParams());
      const chatSendOwner = createChatSendLateFollowupDisposition({
        runId: "chat-send-run",
        originatingChannel: "webchat",
        logGateway: context.logGateway,
        deliver: createChatSendLateReplyFinalizer({
          terminalEntry: undefined,
          accountId: undefined,
          context,
          session: {
            agentId: "main",
            backingSessionId: "stalled-session",
            cfg: {},
            clientRunId: "chat-send-run",
            sessionKey: queueKey,
            sessionLoadOptions: { agentId: "main" },
          },
        }),
      });
      const stalled = await createStalledRun({
        originatingChannel: "webchat",
        queuedFollowupReplyDisposition: { kind: "deliver", deliver: chatSendOwner.deliver },
      });
      await stallBeforeOutput(stalled);
      const replacement = {
        ...stalled.transcriptTarget,
        storePath: `${stalled.transcriptTarget.cwd}/replacement/sessions.json`,
      };
      await replaceSessionEntry(replacement, {
        sessionId: replacement.sessionId,
        updatedAt: 1,
      });
      let diskFull = testCase.diskFull === true;
      const append = transcriptInject.appendInjectedAssistantMessageToTranscript;
      const appendSpy = vi
        .spyOn(transcriptInject, "appendInjectedAssistantMessageToTranscript")
        .mockImplementation(async (params) => {
          if (!diskFull) {
            return await append(params);
          }
          const cause = new SqliteWorkerError("database or disk is full", "outcome-unknown");
          return { ok: false, error: cause.message, cause };
        });
      onTestFinished(() => appendSpy.mockRestore());
      executeAgentTurnMock.mockImplementationOnce(async ({ replyOperation, opts }) => {
        context.chatRunState.updateBuffer(opts.runId, { itemId: "live", text: "Half an answer" });
        await testCase.stop(replyOperation);
        if (testCase.switchStore) {
          setRuntimeConfigSnapshot({ session: { store: replacement.storePath } });
        }
        return {
          runId: opts.runId,
          outcome: {
            kind: "aborted",
            reason: "user",
            ...(testCase.partialRejected ? { partialRejected: true } : {}),
          },
        };
      });

      expect(stalled.runState.continueStalledTurn?.()).toBe(true);
      await settleStalledOwner(stalled);
      await settled.promise;

      expect(drainedRuns).toHaveBeenCalledOnce();
      expect(executeAgentTurnMock).toHaveBeenCalledTimes(2);
      expect(getFollowupQueueDepth(queueKey)).toBe(0);
      const chatEvents = vi
        .mocked(context.broadcast)
        .mock.calls.filter(([event]) => event === "chat")
        .map(([, payload]) => payload);
      expect(chatEvents).toEqual([
        expect.objectContaining({
          state: "error",
          errorMessage: testCase.errorMessage,
        }),
      ]);
      const readSaved = async (target: typeof replacement) =>
        (await loadTranscriptEvents(target)).flatMap((event) => {
          const row = event as {
            customType?: string;
            content?: unknown;
            message?: { openclawAbort?: unknown; openclawDisplayContent?: { text: string }[] };
          };
          if (row.customType === "run-failed-before-reply") {
            return [row.content];
          }
          return row.message?.openclawAbort
            ? (row.message.openclawDisplayContent ?? []).map(({ text }) => text)
            : [];
        });
      diskFull = false;
      await vi.waitFor(
        async () => expect(await readSaved(stalled.transcriptTarget)).toEqual(testCase.saved),
        { timeout: 10_000 },
      );
      expect(await readSaved(replacement)).toEqual([]);
    },
  );

  it("leaves the notice with a group-thread participant whose source declares no reply owner", async () => {
    const stalled = await createStalledRun({
      queuedFollowupReplyDisposition: { kind: "drop", reason: "source-unavailable" },
    });
    await stallBeforeOutput(stalled);

    expect(stalled.runState.continueStalledTurn?.()).toBe(false);
    expect(getFollowupQueueDepth(queueKey)).toBe(0);
    await settleStalledOwner(stalled);
    expect(drainedRuns).not.toHaveBeenCalled();
  });
});
