import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
} from "../../../test/helpers/promise.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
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
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { createChatSendLateFollowupDisposition } from "../../gateway/server-methods/chat-send-late-followup.js";
import { createChatSendLateReplyFinalizer } from "../../gateway/server-methods/chat-send-source-finalization.js";
import { createGatewayRequestContext } from "../../gateway/server-request-context.js";
import { makeContextParams } from "../../gateway/server-request-context.test-support.js";
import { isVerbose, setVerbose } from "../../globals.js";
import { resetLogger } from "../../logging/logger.js";
import { createReplyOperation, type ReplyOperation } from "../../sessions/session-controller.js";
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
import { runAgentTurnWithOutcome } from "./agent-runner-execution-outcome.js";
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
const settings: QueueSettings = { mode: "followup", debounceMs: 0 };

async function createStalledRun(
  options: {
    operatorAuthority?: AdmittedRunOperatorAuthority;
    queuedFollowupReplyDisposition?: FollowupRun["queuedFollowupReplyDisposition"];
    originatingChannel?: string;
    sourceReplyDeliveryMode?: FollowupRun["run"]["sourceReplyDeliveryMode"];
    onObservedReplyDelivery?: () => Promise<void>;
    onAgentRunTerminalOutcome?: (outcome: string) => void;
    onVisibleWorkSessions?: () => Promise<void>;
    resolveReplyDelivery?: () => Promise<"delivered" | "missing" | "pending">;
    skillLibraryAuthoring?: FollowupRun["run"]["skillLibraryAuthoring"];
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
        onAgentRunTerminalOutcome: options.onAgentRunTerminalOutcome,
        onVisibleWorkSessions: options.onVisibleWorkSessions,
        resolveReplyDelivery: options.resolveReplyDelivery,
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

function createSettledTurnResult(
  runId: string,
  result: {
    payloads: Array<{ text: string }>;
    meta: { durationMs: number };
    acceptedSessionSpawns?: Array<{
      runId: string;
      childSessionKey: string;
      sessionUrl?: string;
      label?: string;
    }>;
    sourceReplyDeliveryState?: "delivered";
  } = { payloads: [], meta: { durationMs: 0 } },
  status: "ok" | "failed" = "ok",
) {
  return {
    runId,
    outcome: {
      kind: "settled" as const,
      status,
      result,
      resolved: { provider: "anthropic", model: "claude" },
      fallback: { exhausted: false, attempts: [] },
      autoCompactionCount: 0,
    },
  };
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
    { label: "a successful message_tool_only reply", steered: false },
    { label: "a steered message_tool_only reply", steered: true },
  ] as const)(
    "awaits the in-flight delivery observer before settling $label",
    async ({ steered }) => {
      const cleanup = createDeferred();
      const firstCleanup = createDeferred();
      const finalizationReached = createDeferred();
      const events: string[] = [];
      const onObservedReplyDelivery = vi.fn(async () => {
        if (steered && onObservedReplyDelivery.mock.calls.length === 1) {
          await firstCleanup.promise;
          return;
        }
        await cleanup.promise;
        events.push("observer-settled");
      });
      executeAgentTurnMock.mockImplementationOnce(
        async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          replyOperation?.markSourceReplyDelivered();
          if (steered) {
            firstCleanup.resolve();
            replyOperation?.markSteeredInputAccepted({ inboundAudio: false });
            replyOperation?.markSourceReplyDelivered();
          }
          return createSettledTurnResult("delivered-run");
        },
      );
      const { operation, run } = await createStalledRun({
        sourceReplyDeliveryMode: "message_tool_only",
        onObservedReplyDelivery,
        resolveReplyDelivery: async () => {
          finalizationReached.resolve();
          return "delivered";
        },
      });
      try {
        await awaitGateBeforeSettlement(
          finalizationReached.promise,
          run,
          "run settled before finalization reached delivery observation",
        );
        expect(onObservedReplyDelivery).toHaveBeenCalledTimes(steered ? 2 : 1);
        let settled = false;
        const runDone = run.then(
          (value) => {
            settled = true;
            events.push("run-settled");
            return value;
          },
          (error: unknown) => {
            settled = true;
            events.push("run-rejected");
            throw error;
          },
        );
        await nextEventLoopTurn();
        expect(settled).toBe(false);
        expect(events).toEqual([]);
        cleanup.resolve();
        await expect(runDone).resolves.toBeUndefined();
        expect(events).toEqual(["observer-settled", "run-settled"]);
        expect(onObservedReplyDelivery).toHaveBeenCalledTimes(steered ? 2 : 1);
      } finally {
        firstCleanup.resolve();
        cleanup.resolve();
        await run.catch(() => {});
        operation.complete();
        await operation.ownerSettlement;
      }
    },
  );

  it.each([
    { mode: "automatic", settles: false },
    { mode: "automatic", settles: true },
    { mode: "message_tool_only", settles: false },
    { mode: "message_tool_only", settles: true },
  ] as const)(
    "keeps rejecting observer details out of console and verbose logs ($mode, settles=$settles)",
    async ({ mode, settles }) => {
      const sentinel = "secret-reply-body-sentinel";
      const onObservedReplyDelivery = vi.fn().mockRejectedValue(new Error(sentinel));
      const onAgentRunTerminalOutcome = vi.fn();
      executeAgentTurnMock.mockImplementationOnce(
        async ({
          replyOperation,
          opts,
        }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          replyOperation?.markSourceReplyDelivered();
          if (settles) {
            opts?.onAgentRunTerminalOutcome?.("completed");
            return createSettledTurnResult("delivered-run", {
              payloads: [],
              meta: { durationMs: 0 },
              sourceReplyDeliveryState: "delivered",
            });
          }
          throw new Error("settlement failed");
        },
      );
      const prevVerbose = isVerbose();
      setVerbose(true);
      resetLogger();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { operation, run } = await createStalledRun({
          sourceReplyDeliveryMode: mode,
          onObservedReplyDelivery,
          onAgentRunTerminalOutcome,
        });
        try {
          await expect(run).resolves.toBeUndefined();
          expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
          if (settles) {
            expect(operation.result).toBeNull();
            expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("completed");
          }
        } finally {
          operation.complete();
          await operation.ownerSettlement;
        }
        await nextEventLoopTurn();
        const allOutput = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
          .flat()
          .map(String)
          .join("\n");
        const observerFailureWarnings = warnSpy.mock.calls.filter((call) =>
          call.map(String).join(" ").includes("Observed reply delivery callback failed"),
        );
        expect(allOutput).not.toContain(sentinel);
        expect(observerFailureWarnings).toHaveLength(1);
        if (settles) {
          expect(allOutput).not.toContain("Reply recovery caught an error after final delivery");
        }
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
        setVerbose(prevVerbose);
        resetLogger();
      }
    },
  );

  it.each([
    ["automatic", "settlement failed"],
    ["message_tool_only", "settlement failed"],
    ["automatic", "database is locked"],
  ] as const)(
    "fulfills a delivered %s reply after %s and drains its queue despite a rejecting observer",
    async (sourceReplyDeliveryMode, errorMessage) => {
      const release = createDeferred();
      const onObservedReplyDelivery = vi.fn().mockRejectedValue(new Error("observer failed"));
      executeAgentTurnMock.mockImplementationOnce(
        async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          await release.promise;
          replyOperation?.markSourceReplyDelivered();
          throw new Error(errorMessage);
        },
      );
      const stalled = await createStalledRun({ sourceReplyDeliveryMode, onObservedReplyDelivery });
      const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
      enqueueFollowupRun(queueKey, queued, settings, "message-id", drainedRuns, false);
      release.resolve();
      try {
        await expect(stalled.run).resolves.toBeUndefined();
        expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
      } finally {
        stalled.operation.complete();
        await stalled.operation.ownerSettlement;
      }
      await vi.waitFor(() => expect(drainedRuns).toHaveBeenCalledExactlyOnceWith(queued));
    },
  );

  it("notifies the delivery observer again for a steered input after an earlier final tool send", async () => {
    const onObservedReplyDelivery = vi.fn().mockResolvedValue(undefined);
    const midRunCounts: number[] = [];
    executeAgentTurnMock.mockImplementationOnce(
      async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
        replyOperation?.markSourceReplyDelivered();
        midRunCounts.push(onObservedReplyDelivery.mock.calls.length);
        replyOperation?.markSteeredInputAccepted({ inboundAudio: false });
        replyOperation?.markSourceReplyDelivered();
        midRunCounts.push(onObservedReplyDelivery.mock.calls.length);
        throw new Error("settlement failed");
      },
    );
    const { operation, run } = await createStalledRun({
      sourceReplyDeliveryMode: "message_tool_only",
      onObservedReplyDelivery,
    });
    try {
      await expect(run).resolves.toBeUndefined();
      expect(midRunCounts).toEqual([1, 2]);
      expect(onObservedReplyDelivery).toHaveBeenCalledTimes(2);
    } finally {
      operation.complete();
      await operation.ownerSettlement;
    }
  });

  it("notifies the delivery observer again when a queued continuation delivers its own final reply", async () => {
    mocks.executeFollowups = true;
    const release = createDeferred();
    const settled = createDeferred();
    mocks.followupSettled = settled.resolve;
    const onObservedReplyDelivery = vi.fn().mockResolvedValue(undefined);
    executeAgentTurnMock
      .mockImplementationOnce(
        async ({ replyOperation }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          await release.promise;
          replyOperation?.markSourceReplyDelivered();
          throw new Error("settlement failed");
        },
      )
      .mockImplementationOnce(async () =>
        createSettledTurnResult("queued-followup-run", {
          payloads: [{ text: "Follow-up answer" }],
          meta: { durationMs: 0 },
        }),
      );
    const stalled = await createStalledRun({
      sourceReplyDeliveryMode: "message_tool_only",
      onObservedReplyDelivery,
    });
    const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
    enqueueFollowupRun(queueKey, queued, settings, "message-id", undefined, false);
    release.resolve();
    try {
      await expect(stalled.run).resolves.toBeUndefined();
      expect(onObservedReplyDelivery).toHaveBeenCalledTimes(1);
    } finally {
      stalled.operation.complete();
      await stalled.operation.ownerSettlement;
    }
    await settled.promise;
    expect(mocks.routeReply).toHaveBeenCalledOnce();
    expect(onObservedReplyDelivery).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "a completed turn with visible child work", mode: "settled-ok", expectNotice: false },
    {
      label: "a settled failed turn with visible child work",
      mode: "settled-failed",
      expectNotice: true,
    },
    { label: "a turn that throws before settling", mode: "throws", expectNotice: true },
  ] as const)(
    "preserves the settled run outcome when onVisibleWorkSessions rejects for $label",
    async ({ mode, expectNotice }) => {
      const bookkeepingError = new Error("visible work session persistence failed");
      const runError = new Error("provider crashed");
      const onVisibleWorkSessions = vi.fn().mockRejectedValue(bookkeepingError);
      const onObservedReplyDelivery = vi.fn().mockResolvedValue(undefined);
      const onAgentRunTerminalOutcome = vi.fn();
      const internalEventExecution = {
        onStarted: vi.fn(),
        onFailed: vi.fn(),
        onTerminal: vi.fn(),
      };
      executeAgentTurnMock.mockImplementationOnce(
        async (params: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
          const eventParams = {
            ...params,
            followupRun: {
              ...params.followupRun,
              run: { ...params.followupRun.run, internalEventExecution },
            },
          };
          return await runAgentTurnWithOutcome(eventParams, "delivered-run", async () => {
            params.replyOperation?.markSourceReplyDelivered();
            if (mode === "throws") {
              throw runError;
            }
            return createSettledTurnResult(
              "delivered-run",
              {
                payloads: [],
                meta: { durationMs: 0 },
                acceptedSessionSpawns: [
                  {
                    runId: "child-run",
                    childSessionKey: "agent:main:subagent:child",
                    sessionUrl: "https://example.test/chat/child",
                    label: "Review",
                  },
                ],
                sourceReplyDeliveryState: "delivered",
              },
              mode === "settled-failed" ? "failed" : "ok",
            );
          });
        },
      );
      const { operation, run } = await createStalledRun({
        onVisibleWorkSessions,
        onObservedReplyDelivery,
        onAgentRunTerminalOutcome,
      });
      try {
        if (expectNotice) {
          await expect(run).resolves.toMatchObject({
            isError: true,
            text: expect.stringContaining("OpenClaw couldn’t finish this reply."),
          });
          expect(onObservedReplyDelivery).not.toHaveBeenCalled();
        } else {
          await expect(run).resolves.toBeUndefined();
          expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
        }
        const expectedError = mode === "throws" ? runError : bookkeepingError;
        expect(onVisibleWorkSessions).toHaveBeenCalledTimes(mode === "throws" ? 0 : 1);
        expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
        expect(internalEventExecution.onFailed).toHaveBeenCalledExactlyOnceWith(expectedError);
        expect(internalEventExecution.onTerminal).toHaveBeenCalledExactlyOnceWith(
          "delivered-run",
          "failed",
          undefined,
        );
        expect(operation.result).toMatchObject({
          kind: "failed",
          code: "run_failed",
          cause: expectedError,
        });
      } finally {
        operation.complete();
        await operation.ownerSettlement;
      }
    },
  );

  it.each([
    ["settlement failed", "OpenClaw couldn’t finish this reply."],
    ["database is locked", "OpenClaw is busy saving your conversation."],
  ])("keeps the failed-run notice after %s", async (errorMessage, notice) => {
    executeAgentTurnMock.mockImplementationOnce(
      async ({
        replyOperation,
        opts,
      }: Parameters<typeof AgentRunnerExecution.executeAgentTurn>[0]) => {
        replyOperation?.markSourceReplyDelivered();
        opts?.onAgentRunTerminalOutcome?.("failed");
        throw new Error(errorMessage);
      },
    );
    const { operation, run } = await createStalledRun();
    try {
      await expect(run).resolves.toMatchObject({
        isError: true,
        text: expect.stringContaining(notice),
      });
      expect(operation.sourceReplyDelivered).toBe(true);
    } finally {
      operation.complete();
    }
  });

  it("settles a real Code Mode bridge that never replies at the quiet-tool bound and drains newer input", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const bridgeStarted = createTestCheckpoint();
    const toolSettled = createDeferred<unknown>();
    const bridge = pluginToolWithExecute("never_reply", "Never replies", async () => {
      bridgeStarted.resolve();
      return await new Promise<never>(() => {});
    });
    executeAgentTurnMock.mockImplementationOnce(
      async ({ replyOperation }: { replyOperation: ReplyOperation }) => {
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
      await bridgeStarted.waitBefore(stalled.run, "Code Mode settled before the bridge started");
      const startedAt = Date.now();
      const queued = createQueuedRequest(stalled, { senderId: "traveler", to: "12345" });
      expect(enqueueFollowupRun(queueKey, queued, settings, "message-id", drainedRuns, false)).toBe(
        true,
      );
      vi.setSystemTime(startedAt + SESSION_WATCHDOG_QUIET_TOOL_MS - 1);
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
      errorMessage:
        "⚠️ This turn was interrupted because it stopped making progress. Please try again.",
    },
    {
      name: "runs out of time",
      stop: async (operation: ReplyOperation) => {
        operation.watchdog.attachAttempt({ assertCurrent() {} }).setExecutionDeadline(Date.now());
        await operation.watchdog.tick();
        expect(operation.recoveryClassification).toBe("execution_deadline");
      },
      errorMessage:
        "⚠️ The request took too long. Check the conversation for any completed work before trying again.",
    },
  ])(
    "sends one Web UI notice, not a second recovery, when the recovery $name",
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
      executeAgentTurnMock.mockImplementationOnce(async ({ replyOperation }) => {
        await testCase.stop(replyOperation);
        return { runId: "recovery-run", outcome: { kind: "aborted", reason: "user" } };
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
