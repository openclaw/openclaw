import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { persistApprovedCliUserTurnTranscript } from "../../agents/cli-runner/cli-run-transcript.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { registerPendingAgentQuestion } from "../../agents/harness/gateway-question.js";
import { bindReplyInputChannel } from "../../agents/harness/host-private-capabilities.js";
import { modelDefinition, providerConfig } from "../../agents/model-auth.fixtures.test-support.js";
import {
  beginForegroundSessionMaintenance,
  waitForSessionMaintenance,
} from "../../agents/session-maintenance/coordinator.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../../agents/test-helpers/model-fallback-runner.test-support.js";
import { createUsageFixture } from "../../agents/test-helpers/usage-fixtures.js";
import { setRuntimeConfigSnapshot, type OpenClawConfig } from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../../config/sessions/types.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { settlePendingFinalDelivery } from "../../infra/outbound/delivery-completion.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { peekSystemEvents } from "../../infra/system-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import {
  registerMemoryCapability,
  type MemoryFlushPlanResolver,
} from "../../plugins/memory-state.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { noteReplyOperationSteeredUserInput } from "../../sessions/reply-operation-steered-input.js";
import {
  createReplyOperation,
  getSessionControllerOperation,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createCommandTurnContext } from "../command-turn-context.js";
import type { VisibleWorkSession } from "../get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  compactState,
  loadCronStoreMock,
  rootDir,
  runCliAgentMock,
  runEmbeddedAgentMock,
  runWithModelFallbackMock,
  registerRawTracePayloadTest,
  runtimeErrorMock,
  sessionFixture,
  sessionState,
  setupAgentRunnerTestHooks,
  storedSession,
  tempDirs,
} from "./agent-runner.misc.runreplyagent.test-support.js";
import { type BaseRunOptions, createBaseRun } from "./agent-runner.runreplyagent.test-support.js";
import { clearPendingFinalDeliveryAfterSuccess } from "./dispatch-from-config.pending-final.js";
import { scheduleFollowupDrain } from "./queue.js";
import { REPLY_OPERATION_RUN_STATE } from "./reply-operation-run-state.js";
import { buildTestCtx } from "./test-ctx.js";

function registerMemoryFlushPlanResolverForTest(resolver: MemoryFlushPlanResolver): void {
  registerMemoryCapability("memory-core", { flushPlanResolver: resolver });
}

type RunWithModelFallbackParams = TestModelFallbackRunnerParams;

const requireRecord = createRequireRecord("record", "expected-label-object");

function agentRun(options: BaseRunOptions = {}) {
  return createBaseRun({
    ...options,
    run: { agentId: "main", agentDir: path.join(rootDir, "agent"), ...options.run },
  });
}

function assistantMessage(input: number, output: number, text = "NO_REPLY") {
  return makeAssistantMessageFixture({
    provider: "anthropic",
    api: "anthropic-messages",
    model: "claude-opus-4-6",
    content: [{ type: "text", text }],
    stopReason: "stop",
    errorMessage: undefined,
    usage: createUsageFixture(input, output, input + output),
  });
}

function flushPlan(overrides: { softThresholdTokens?: number; systemPrompt?: string } = {}) {
  return {
    softThresholdTokens: 4_000,
    reserveTokensFloor: 20_000,
    forceFlushTranscriptBytes: 1_000_000_000,
    prompt: "Pre-compaction memory flush.",
    systemPrompt: "Write durable memory, then reply NO_REPLY.",
    relativePath: "memory/active.md",
    ...overrides,
  };
}

function channelRun(provider: string, to: string, options: BaseRunOptions = {}) {
  return createBaseRun({
    ...options,
    context: {
      Provider: provider,
      OriginatingTo: to,
      AccountId: "primary",
      MessageSid: "msg",
      ...options.context,
    },
    run: { messageProvider: provider, thinkLevel: "low", ...options.run },
  });
}

function replyResult<T extends Record<string, unknown>>(text: string, meta: T) {
  return { payloads: [{ text }], meta };
}

function replyText(result: Awaited<ReturnType<typeof runReplyAgent>>) {
  return (Array.isArray(result) ? result : [result])
    .map((payload) => payload?.text ?? "")
    .join("\n");
}

function expectReplyText(result: unknown, text: string): void {
  expect(requireRecord(result, "reply result")).toMatchObject({ text });
}

await vi.hoisted(async () => {
  await import("./agent-runner.misc.runreplyagent.test-support.js");
});
const { runReplyAgent } = await import("./agent-runner-run.js");

setupAgentRunnerTestHooks();

it("refuses an unbound question without falling through to active-run queueing", async () => {
  const gatewayCall = vi.fn(async () => ({ status: "answered" }));
  const reservation = registerPendingAgentQuestion({
    questionId: "ask_direct_cli_answer",
    sessionKey: "main",
    questions: [
      {
        id: "color",
        header: "Color",
        question: "Which color?",
        options: [{ label: "Blue" }, { label: "Green" }],
      },
    ],
    gatewayCall,
    answer: Promise.resolve({ status: "pending" }),
  });
  reservation.attachRegistration(Promise.resolve({ id: "ask_direct_cli_answer" }));
  const replyOperationRunState = {};
  const testRun = createBaseRun({
    context: { agentText: "Green" },
    followup: { transcriptPrompt: "Green" },
    reply: {
      commandBody: "Green",
      transcriptCommandBody: "Green",
      sessionKey: "main",
      isActive: true,
      shouldSteer: true,
      opts: { [REPLY_OPERATION_RUN_STATE]: replyOperationRunState },
    },
  });

  try {
    await expect(testRun.run()).resolves.toEqual({
      text: expect.stringContaining("pending question has no prepared creator authority"),
      isError: true,
    });
    expect(gatewayCall).not.toHaveBeenCalled();
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(runCliAgentMock).not.toHaveBeenCalled();
    expect(testRun.typing.cleanup).toHaveBeenCalledOnce();
  } finally {
    reservation.dispose();
  }
});

const directChat = { channel: "telegram", accountId: "primary", to: "telegram:42" };

function readQuestionRun(runId: string) {
  const { replyOrigin, replyShowsQuestions } = getAgentRunContext(runId) ?? {};
  return { replyOrigin, replyShowsQuestions };
}

it.each([
  { label: "a message sent in that chat", input: "telegram", shown: true },
  {
    label: "a message sent there after /send off",
    input: "telegram",
    sendPolicy: "deny" as const,
    shown: false,
  },
  {
    label: "a message sent there while session.sendPolicy denies replies",
    input: "telegram",
    config: { session: { sendPolicy: { default: "deny" as const } } },
    shown: false,
  },
  {
    label: "a native command",
    input: "telegram",
    context: { CommandTurn: createCommandTurnContext("native", { authorized: true }) },
    shown: false,
  },
  { label: "a scheduled job", input: undefined, shown: false },
  { label: "a Gateway send that names that chat", input: "webchat", shown: false },
])("records whether a direct reply shows questions: $label", async (test) => {
  const sessionEntry = { sessionId: "session", updatedAt: 1, sendPolicy: test.sendPolicy };
  let recorded: unknown;
  runEmbeddedAgentMock.mockImplementationOnce(async (params: { runId: string }) => {
    recorded = readQuestionRun(params.runId);
    return replyResult("done", {});
  });
  const { followupRun, run } = channelRun("telegram", directChat.to, {
    context: { OriginatingChannel: "telegram", ...test.context },
    run: { config: test.config ?? {} },
    reply: { sessionKey: "main", sessionEntry, sessionStore: { main: sessionEntry } },
  });
  bindReplyInputChannel(followupRun.run, test.input);

  await run();

  expect(recorded).toEqual({ replyOrigin: directChat, replyShowsQuestions: test.shown });
});

it("does not count on a queued reply to show questions", async () => {
  const { storePath, sessionKey, reply } = await storedSession({}, "agent:main:main");
  let recorded: unknown;
  runEmbeddedAgentMock.mockImplementationOnce(async (params: { runId: string }) => {
    recorded = readQuestionRun(params.runId);
    return replyResult("done", {});
  });
  const { createFollowupRunner } =
    await vi.importActual<typeof import("./followup-runner.js")>("./followup-runner.js");
  const { followupRun } = channelRun("telegram", directChat.to, {
    followup: {
      originatingChannel: "telegram",
      originatingTo: directChat.to,
      originatingAccountId: directChat.accountId,
      originatingChatType: "direct",
    },
    run: { agentId: "main", sessionKey, config: { session: { store: storePath } } },
  });
  bindReplyInputChannel(followupRun.run, "telegram");

  await createFollowupRunner({
    typingMode: "never",
    defaultModel: "anthropic/claude-opus-4-6",
    ...reply,
  })(followupRun);

  expect(recorded).toEqual({ replyOrigin: directChat, replyShowsQuestions: undefined });
});

describe("runReplyAgent auto-compaction token update", () => {
  it.each([
    { preempted: false, retiredGateway: false },
    { preempted: true, retiredGateway: false },
    { preempted: false, retiredGateway: true },
    { preempted: false, retiredGateway: false, compactAfterFlush: true },
  ])(
    "defers optional memory until real delivery settles ($preempted, retired=$retiredGateway, compact=$compactAfterFlush)",
    async ({ preempted, retiredGateway, compactAfterFlush = false }) => {
      const tmp = tempDirs.make("openclaw-early-flush-");
      const storePath = path.join(tmp, "sessions.json");
      const sessionKey = "agent:main:main";
      const scope = { agentId: "main", sessionId: "session", sessionKey, storePath };
      const sessionEntry = sessionFixture({
        totalTokens: 10_920,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        compactionCount: 0,
      });
      const reply = { ...sessionState(sessionKey, sessionEntry), storePath };
      const prompt = "What is two plus two? Answer in one short sentence without tools.";
      const onReplyOperationOwned = vi.fn<(operation: ReplyOperation) => boolean>(() => true);
      const delivery = createDeferred();
      const requestBudget = {
        contextWindow: 32_768,
        reserveTokens: 8_192,
        fixedTokens: 9_500,
        pendingTokens: 512,
        pendingUserIdempotencyKey: "processed-user",
      };
      let memoryParams: RunEmbeddedAgentInternalParams | undefined;
      let memoryScope: ReturnType<typeof getPluginRuntimeGatewayRequestScope>;
      let gatewayActive = true;
      const gatewayContext = {
        terminalSessions: {},
        resolveGatewayContext: () => (gatewayActive ? gatewayContext : undefined),
      } as never;
      const resolveGatewayContext = () => gatewayContext;
      let releaseForeground: (() => void) | undefined;
      const config = providerConfig("anthropic", {
        baseUrl: "https://example.test",
        models: [
          modelDefinition("claude-opus-4-6", {
            name: "Test model",
            contextTokens: 32_768,
            reasoning: false,
          }),
        ],
      });
      registerMemoryFlushPlanResolverForTest(({ cfg, contextWindowTokens }) => {
        expect(cfg?.models?.providers?.anthropic?.models).toMatchObject([
          { id: "claude-opus-4-6", contextTokens: 32_768 },
        ]);
        expect(contextWindowTokens).toBe(32_768);
        return flushPlan();
      });
      runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentInternalParams) => {
        expect(params.config?.models?.providers?.anthropic?.models).toEqual(
          config.models?.providers?.anthropic?.models,
        );
        if (params.trigger === "memory") {
          memoryParams = params;
          memoryScope = getPluginRuntimeGatewayRequestScope();
          const privateTranscript = expectDefined(params.sessionManager, "memory transcript");
          expect(privateTranscript.getSessionTarget()).toBeUndefined();
          privateTranscript.appendMessage(assistantMessage(7_039, 34));
          return {
            payloads: [],
            meta: { agentMeta: { lastCallUsage: { input: 7_039, output: 34 } } },
          };
        }
        expect(params.prompt).toContain(prompt);
        params.onSuccessfulAuthProfile?.(undefined);
        params.onCompactionRequestBudget?.(requestBudget);
        return replyResult("Two plus two is four.", {
          agentMeta: {
            sessionId: "session",
            agentHarnessId: "openclaw",
            provider: "anthropic",
            model: "claude-opus-4-6",
            lastCallUsage: { input: compactAfterFlush ? 26_000 : 10_920, output: 10 },
          },
        });
      });
      try {
        setRuntimeConfigSnapshot(config, config);
        await replaceSessionEntry(scope, sessionEntry);
        SessionManager.open(scope, tmp).appendMessage(assistantMessage(10_920, 10));
        const turn = agentRun({
          followup: { prompt },
          run: {
            agentDir: path.join(tmp, "agent"),
            sessionKey,
            sessionFile: path.join(tmp, "session.jsonl"),
            workspaceDir: tmp,
            model: "claude-opus-4-6",
            config,
            timeoutMs: 600_000,
            senderIsOwner: true,
          },
          reply: {
            commandBody: prompt,
            ...reply,
            opts: { onReplyOperationOwned },
          },
        });
        const result = await withPluginRuntimeGatewayRequestScope(
          {
            isWebchatConnect: () => false,
            resolveGatewayContext,
            nodePlacementGrantAuthority: {
              agentId: "main",
              sessionKey,
              runId: "foreground",
              assertCurrent: () => {},
            },
          },
          turn.run,
        );
        const operation = expectDefined(
          onReplyOperationOwned.mock.calls[0]?.[0],
          "admitted reply operation",
        );

        expect(compactState.compactEmbeddedAgentSessionMock).not.toHaveBeenCalled();
        expect(runtimeErrorMock).not.toHaveBeenCalled();
        expect(runEmbeddedAgentMock.mock.calls.map(([params]) => params.trigger)).toEqual(["user"]);
        expectReplyText(result, "Two plus two is four.");
        expect(loadSessionEntry(scope)?.memoryFlush).toBeUndefined();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        operation.completeWithAfterClearBarrier(delivery.promise, 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(runEmbeddedAgentMock.mock.calls.map(([params]) => params.trigger)).toEqual(["user"]);
        let maintenanceSettled = false;
        const maintenance = waitForSessionMaintenance(sessionKey).then(() => {
          maintenanceSettled = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(maintenanceSettled).toBe(false);
        if (preempted) {
          releaseForeground = await beginForegroundSessionMaintenance(sessionKey);
        }
        vi.useRealTimers();
        const completion = getReplyPayloadMetadata(
          expectDefined(Array.isArray(result) ? result[0] : result, "delivered reply"),
        )?.pendingFinalDeliveryCompletion;
        expect(completion).toBeDefined();
        await settlePendingFinalDelivery({ kind: "pending-final", ...completion! }, "delivered");
        await clearPendingFinalDeliveryAfterSuccess(completion);
        gatewayActive = !retiredGateway;
        delivery.resolve();
        await operation.ownerSettlement;
        await maintenance;
        expect(runEmbeddedAgentMock.mock.calls.map(([params]) => params.trigger)).toEqual(
          preempted || retiredGateway ? ["user"] : ["user", "memory"],
        );
        if (preempted || retiredGateway) {
          expect(loadSessionEntry(scope)?.memoryFlush).toBeUndefined();
        } else {
          expect(memoryParams?.senderIsOwner).toBe(false);
          expect(memoryScope?.nodePlacementGrantAuthority).toBeUndefined();
          expect(memoryScope?.resolveGatewayContext?.()).toBe(gatewayContext);
          expect(loadSessionEntry(scope)?.memoryFlush).toMatchObject({
            kind: "succeeded",
            compactionCount: 0,
          });
          if (compactAfterFlush) {
            expect(compactState.compactEmbeddedAgentSessionMock).not.toHaveBeenCalled();
          }
        }
      } finally {
        vi.useRealTimers();
        delivery.resolve();
        onReplyOperationOwned.mock.calls[0]?.[0].complete();
        releaseForeground?.();
        await waitForSessionMaintenance(sessionKey);
      }
    },
  );

  it("keeps a provided reply operation active until final delivery completes", async () => {
    const sessionKey = "main";
    const sessionEntry = sessionFixture({ totalTokens: 50_000 });
    const replyOperation = createReplyOperation({
      sessionKey,
      sessionId: sessionEntry.sessionId,
      resetTriggered: false,
    });
    const deliveryOrder: string[] = [];
    runEmbeddedAgentMock.mockResolvedValue(replyResult("ok", { agentMeta: {} }));

    vi.mocked(scheduleFollowupDrain).mockImplementation((key) => {
      expect(key).toBe(sessionKey);
      expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
      deliveryOrder.push("followup");
    });

    const result = await agentRun({
      run: { reasoningLevel: "on" },
      reply: { queueKey: sessionKey, ...sessionState(sessionKey, sessionEntry), replyOperation },
    }).run();

    expectReplyText(result, "ok");
    expect(getSessionControllerOperation(sessionKey)).toBe(replyOperation);
    expect(replyOperation.result).toBeNull();
    expect(scheduleFollowupDrain).not.toHaveBeenCalled();

    deliveryOrder.push("final");
    replyOperation.complete();

    expect(deliveryOrder).toEqual(["final", "followup"]);
    expect(scheduleFollowupDrain).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, "aborted_by_user"],
    [true, "aborted_for_supersession"],
  ] as const)(
    "records a settled fallback cancellation (superseded=%s) without losing committed compaction",
    async (superseded, expectedCode) => {
      const upstreamAbort = new AbortController();
      const { storePath, sessionKey, sessionEntry, reply } = await storedSession(
        {
          sessionId: "session-upstream-cancelled",
          lifecycleRevision: "original-generation",
          compactionCount: 3,
          totalTokens: 50_000,
        },
        `${superseded ? "superseded" : "upstream-cancelled"}-settled-fallback`,
      );
      const onReplyOperationOwned = vi.fn<(operation: ReplyOperation) => boolean>(() => true);
      const candidateSettled = createDeferred();
      const fallbackRelease = createDeferred();
      runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          params.onCompactionAccounting?.({
            kind: "durable",
            count: 1,
            currentContextSnapshot: { tokens: 40 },
            target: {
              agentId: "main",
              sessionId: sessionEntry.sessionId,
              sessionKey,
              storePath,
              lifecycleRevision: sessionEntry.lifecycleRevision,
              activeWriterRunId: undefined,
            },
          });
          return replyResult("late reply", {
            agentMeta: { compactionCount: 1, compactionTokensAfter: 40 },
          });
        },
      );
      runWithModelFallbackMock.mockImplementationOnce(
        async (params: RunWithModelFallbackParams) => {
          const result = await runInitialModelFallbackAttempt(params);
          candidateSettled.resolve();
          await fallbackRelease.promise;
          return { result, provider: params.provider, model: params.model, attempts: [] };
        },
      );
      const baseRun = agentRun({
        run: {
          sessionId: sessionEntry.sessionId,
          sessionKey,
          reasoningLevel: "on",
        },
        reply: {
          ...reply,
          opts: { abortSignal: upstreamAbort.signal, onReplyOperationOwned },
        },
      });

      try {
        const pending = baseRun.run();
        await awaitGateBeforeSettlement(
          candidateSettled.promise,
          pending,
          "Reply settled before the fallback candidate completed",
        );
        const replyOperation = expectDefined(
          onReplyOperationOwned.mock.calls[0]?.[0],
          "admitted reply operation",
        );
        if (superseded) {
          replyOperation.supersede();
        } else {
          upstreamAbort.abort(new Error("caller cancelled"));
        }
        fallbackRelease.resolve();

        expect(await pending).toEqual({});
        expect(replyOperation.result).toEqual({ kind: "aborted", code: expectedCode });
        expect(
          loadSessionEntry({ storePath, sessionKey, readConsistency: "latest" }),
        ).toMatchObject({
          sessionId: sessionEntry.sessionId,
          lifecycleRevision: "original-generation",
          compactionCount: 4,
          totalTokens: 40,
          totalTokensFresh: true,
        });
        expect(peekSystemEvents(resolveSystemEventQueueKey(sessionKey, "main"))).toEqual([]);
      } finally {
        fallbackRelease.resolve();
        onReplyOperationOwned.mock.calls[0]?.[0].complete();
      }
    },
  );
});

describe("runReplyAgent block streaming", () => {
  function runBlockStreaming(opts: NonNullable<Parameters<typeof runReplyAgent>[0]["opts"]>) {
    return channelRun("discord", "channel:C1", {
      run: {
        config: {
          agents: {
            defaults: { blockStreamingCoalesce: { minChars: 1, maxChars: 200, idleMs: 0 } },
          },
        },
        reasoningLevel: "on",
        blockReplyBreak: "text_end",
      },
      reply: {
        opts,
        blockStreamingEnabled: true,
        blockReplyChunking: { minChars: 1, maxChars: 200, breakPreference: "paragraph" },
        resolvedBlockStreamingBreak: "text_end",
      },
    }).run();
  }

  it("returns the final payload when onBlockReply times out", async () => {
    vi.useFakeTimers();
    let sawAbort = false;
    const blockReplyStarted = createDeferred();

    const onBlockReply = vi.fn((_payload, context) => {
      return new Promise<void>((resolve) => {
        context?.abortSignal?.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            resolve();
          },
          { once: true },
        );
        blockReplyStarted.resolve();
      });
    });

    runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const block = params.onBlockReply as ((payload: { text?: string }) => void) | undefined;
      block?.({ text: "Chunk" });
      return replyResult("Final message", {});
    });

    const resultPromise = runBlockStreaming({ onBlockReply, blockReplyTimeoutMs: 1 });

    await blockReplyStarted.promise;
    await vi.advanceTimersByTimeAsync(5);
    const result = await resultPromise;

    expect(sawAbort).toBe(true);
    expectReplyText(result, "Final message");
  });
});

it("delivers tool progress with inline on over stored full", async () => {
  const override = "on";
  const { storePath, sessionKey, reply } = await storedSession({ verboseLevel: "full" });
  const onToolResult = vi.fn(async (_payload: ReplyPayload) => {});
  const onRunVerbosityResolved = vi.fn();
  runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
    expect(onRunVerbosityResolved).toHaveBeenCalledExactlyOnceWith({
      verboseLevelOverride: override,
      resolvedVerboseLevel: override,
    });
    if (params.shouldEmitToolResult?.()) {
      await params.onToolResult?.({ text: "Tool summary" });
    }
    if (params.shouldEmitToolOutput?.()) {
      await params.onToolResult?.({ text: "Tool output" });
    }
    return replyResult("Done", {});
  });
  const result = await createBaseRun({
    run: { sessionKey, verboseLevel: override, verboseLevelOverride: override },
    reply: {
      ...reply,
      resolvedVerboseLevel: override,
      opts: { onToolResult, onRunVerbosityResolved },
    },
  }).run();
  expect(onToolResult.mock.calls.map(([payload]) => payload.text)).toEqual(["Tool summary"]);
  expect(loadSessionEntry({ storePath, sessionKey })?.verboseLevel).toBe("full");
  expectReplyText(result, "Done");
});

describe("runReplyAgent Active Memory inline debug", () => {
  it.each([
    ["off", "on", undefined, true],
    ["on", "off", undefined, false],
    ["off", "on", "off", false],
    ["on", "off", "on", true],
  ] as const)(
    "refreshes authorized plugin trace %s → %s with override %s (visible=%s)",
    async (stored, live, override, visible) => {
      const { storePath, sessionEntry, reply } = await storedSession({ traceLevel: stored });
      runEmbeddedAgentMock.mockImplementationOnce(async () => {
        await replaceSessionEntry(
          { storePath, sessionKey: "main" },
          {
            ...sessionEntry,
            traceLevel: live,
            pluginDebugEntries: [
              { pluginId: "active-memory", lines: ["🔎 Active Memory Debug: trace"] },
            ],
          },
        );
        return replyResult("Normal reply", {});
      });
      const result = await createBaseRun({
        run: { traceAuthorized: true, traceLevelOverride: override },
        reply,
      }).run();
      expect(replyText(result).includes("Active Memory Debug")).toBe(visible);
      expect(replyText(result)).not.toContain("Model Input (User Role)");
      expect(loadSessionEntry({ storePath, sessionKey: "main" })?.traceLevel).toBe(live);
    },
  );

  registerRawTracePayloadTest({
    run: (sessionKey, reply) =>
      channelRun("telegram", "chat:1", {
        context: { CommandBody: "/trace raw show me everything" },
        run: {
          agentId: "main",
          sessionKey,
          sessionFile: sessionKey,
          reasoningLevel: "on",
          thinkLevel: "low",
          traceAuthorized: true,
        },
        reply,
      }).run(),
  });
});

it("does not leak hook-blocked CLI input in raw trace payloads", async () => {
  const blocked =
    "Your message could not be sent: The agent cannot read this message. (blocked by policy-plugin)";
  const secret = "secret hitl prompt";
  runCliAgentMock.mockResolvedValueOnce({
    payloads: [{ text: blocked, isError: true }],
    meta: {
      error: { kind: "hook_block", message: blocked },
      agentMeta: { provider: "claude-cli", model: "opus-4.5" },
      executionTrace: {
        winnerProvider: "claude-cli",
        winnerModel: "opus-4.5",
        attempts: [
          {
            provider: "claude-cli",
            model: "opus-4.5",
            result: "error",
            reason: "before_agent_run blocked the run",
          },
        ],
        fallbackUsed: false,
        runner: "cli",
      },
    },
  });

  const sessionEntry = sessionFixture({ traceLevel: "raw" });
  const result = await channelRun("webchat", "session:1", {
    context: {
      CommandBody: secret,
      RawBody: secret,
      BodyForAgent: secret,
      Body: secret,
    },
    followup: { prompt: secret, summaryLine: secret },
    run: {
      agentId: "main",
      traceAuthorized: true,
      provider: "claude-cli",
      model: "opus-4.5",
    },
    reply: {
      commandBody: secret,
      sessionEntry,
      sessionStore: { main: sessionEntry },
      defaultModel: "claude-cli/opus-4.5",
    },
  }).run();

  const texts = replyText(result);
  expect(texts).toContain(blocked);
  expect(texts).toContain("Summary: fallback=no attempts=1");
  expect(texts).toContain("Model Input (User Role):\n~~~text\n<empty>\n~~~");
  expect(texts).toContain("Model Output (Assistant Role):\n~~~text\n<empty>\n~~~");
  expect(texts).not.toContain("winner=");
  expect(texts).not.toContain(secret);
});

describe("runReplyAgent messaging tool dedupe", () => {
  it.each([
    {
      state: undefined,
      routed: true,
      outcome: "deduped",
      text: "hello world!",
      sourceReplyFinal: undefined,
    },
    {
      state: "missing",
      routed: true,
      outcome: "deduped",
      text: "hello world!",
      sourceReplyFinal: undefined,
    },
    { state: undefined, routed: true, outcome: "deduped", text: "Done", sourceReplyFinal: false },
    { state: "missing", routed: true, outcome: "deduped", text: "Done", sourceReplyFinal: false },
    { state: undefined, routed: false, outcome: "reply", text: "Done", sourceReplyFinal: false },
    { state: undefined, routed: true, outcome: "deduped", text: "✅", sourceReplyFinal: false },
    {
      state: undefined,
      routed: true,
      outcome: "deduped",
      text: "hello world!",
      sourceReplyFinal: false,
    },
  ] as const)(
    "requires current-source evidence before suppressing a deduplicated final: $state/$routed/$text/$sourceReplyFinal",
    async ({ state, routed, outcome, text, sourceReplyFinal }) => {
      runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text }],
        sourceReplyDeliveryState: state,
        messagingToolSentTexts: [text],
        messagingToolSentTargets: routed
          ? [{ tool: "slack", provider: "slack", to: "channel:C1", text, sourceReplyFinal }]
          : undefined,
        meta: {},
      });
      const result = await channelRun("slack", "channel:C1").run();
      if (outcome === "deduped") {
        expect(result).toBeUndefined();
      } else if (outcome === "reply") {
        expect(result).toMatchObject({ text });
        expect(result).not.toHaveProperty("isError", true);
      } else {
        expect(result).toMatchObject({ isError: true, text: expect.any(String) });
      }
    },
  );

  it.each([
    {
      name: "a file with text",
      media: ["https://example.com/a.pdf"],
      text: "Report",
      outcome: "deduped",
    },
    { name: "only a file", media: ["https://example.com/a.pdf"], outcome: "deduped" },
    {
      name: "only a file without proof that it arrived",
      media: ["https://example.com/a.pdf"],
      unproven: true,
      outcome: "missing",
    },
    {
      name: "only several files",
      media: ["https://example.com/a.pdf", "https://example.com/b.pdf"],
      outcome: "deduped",
    },
    {
      name: "only the file of a captioned send",
      media: ["https://example.com/a.pdf"],
      caption: "Here is the report.",
      outcome: "deduped",
    },
    {
      name: "a partly sent album",
      media: ["https://example.com/a.jpg"],
      text: "Album",
      partial: true,
      outcome: "reply",
    },
    { name: "partly sent text", text: "Long answer.", partial: true, outcome: "reply" },
    { name: "the answer to an earlier message", text: "Done.", steer: true, outcome: "missing" },
    {
      name: "an earlier answer without a delivery state",
      text: "Done.",
      steer: true,
      stateless: true,
      outcome: "missing",
    },
    {
      name: "a file whose send failed",
      media: ["https://example.com/a.pdf"],
      failed: true,
      outcome: "reply",
    },
    { name: "an empty reply after a failed send", failed: true, outcome: "missing" },
    {
      name: "nothing after a sent file",
      media: ["https://example.com/a.pdf"],
      unanswered: true,
      outcome: "missing",
    },
    {
      name: "a file with speech that was not sent yet",
      media: ["https://example.com/a.pdf"],
      speech: true,
      outcome: "speech",
    },
  ] as {
    name: string;
    media?: string[];
    text?: string;
    caption?: string;
    partial?: true;
    unproven?: true;
    failed?: true;
    unanswered?: true;
    speech?: true;
    steer?: true;
    stateless?: true;
    outcome: string;
  }[])(
    "settles a reply that repeats $name as $outcome",
    async ({
      media,
      text,
      caption = text,
      partial,
      unproven,
      failed,
      unanswered,
      speech,
      steer,
      stateless,
      outcome,
    }) => {
      runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
        if (steer) {
          noteReplyOperationSteeredUserInput(
            expectDefined(findSessionControllerOperationByRunId(params.runId), "reply operation"),
          );
        }
        return {
          payloads:
            !unanswered && (text || media)
              ? [
                  setReplyPayloadMetadata(
                    { text, mediaUrls: media },
                    speech ? { tts: { tagged: true, text: "Spoken." } } : {},
                  ),
                ]
              : [],
          sourceReplyDeliveryState: stateless ? undefined : "missing",
          messagingToolSentTexts: failed || !caption ? [] : [caption],
          messagingToolSentMediaUrls: failed ? [] : (media ?? []),
          messagingToolSentTargets: failed
            ? []
            : [
                {
                  tool: "slack",
                  provider: "slack",
                  to: "channel:C1",
                  text: caption,
                  mediaUrls: media,
                  partialDelivery: partial,
                  allMediaDelivered: !unproven,
                },
              ],
          meta: {},
        };
      });
      const result = await channelRun("slack", "channel:C1").run();
      if (outcome === "deduped") {
        expect(result).toBeUndefined();
      } else if (outcome === "reply") {
        expect(result).toMatchObject({
          ...(text ? { text } : {}),
          ...(media ? { mediaUrls: media } : {}),
        });
      } else if (outcome === "speech") {
        const [reply] = [result].flat();
        expect(reply?.mediaUrls).toBeUndefined();
        expect(getReplyPayloadMetadata(reply ?? {})?.tts?.text).toBe("Spoken.");
      } else {
        expect(result).toMatchObject({ isError: true, text: expect.any(String) });
      }
    },
  );
});

it.each([
  ["unrelated cron jobs", "I'll remind you tomorrow morning.", false],
  ["a failed cron store read", "I'll remind you after lunch.", true],
] as const)("appends a guard note with %s", async (_label, text, readFailed) => {
  if (readFailed) {
    loadCronStoreMock.mockRejectedValueOnce(new Error("store read failed"));
  } else {
    loadCronStoreMock.mockResolvedValueOnce({
      version: 1,
      jobs: [
        {
          id: "unrelated-job",
          name: "daily-news",
          enabled: true,
          sessionKey: "other-session",
          createdAtMs: Date.now() - 60_000,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });
  }
  runEmbeddedAgentMock.mockResolvedValueOnce({
    payloads: [{ text }],
    meta: {},
    successfulCronAdds: 0,
  });
  const result = await channelRun("telegram", "chat", {
    context: { Surface: "telegram" },
    reply: { sessionKey: "main" },
  }).run();
  expect(loadCronStoreMock).toHaveBeenCalled();
  expectReplyText(result, text + "\n\nNote: This reply won’t trigger a reminder on its own.");
});

describe("completed reminder confirmations", () => {
  const text = "Done! I've set a reminder for 9am tomorrow.";
  const note =
    "Note: OpenClaw didn’t create a new reminder or automation. Check whether one already exists before scheduling another.";
  const bundled = { agentMeta: { agentHarnessId: "openclaw" } };
  const noCalls = { calls: 0, tools: [] };

  it.each([
    ["bundled, omitted tool summary", { meta: bundled, successfulCronAdds: 0 }, true],
    [
      "bundled, zero tool calls",
      { meta: { ...bundled, toolSummary: noCalls }, successfulCronAdds: 0 },
      true,
    ],
    ["bundled, created a job", { meta: bundled, successfulCronAdds: 1 }, false],
    [
      "bundled, used another tool",
      { meta: { ...bundled, toolSummary: { calls: 1, tools: ["exec"] } }, successfulCronAdds: 0 },
      false,
    ],
    ["bundled, missing scheduler count", { meta: { ...bundled, toolSummary: noCalls } }, false],
    [
      "fallback recorded by the harness",
      { meta: { ...bundled, executionTrace: { fallbackUsed: true } }, successfulCronAdds: 0 },
      false,
    ],
    ["no tool or harness facts", { meta: {} }, false],
    [
      "unknown harness, zero counts",
      { meta: { toolSummary: noCalls }, successfulCronAdds: 0 },
      false,
    ],
    [
      "Codex, zero counts",
      {
        meta: { agentMeta: { agentHarnessId: "codex" }, toolSummary: noCalls },
        successfulCronAdds: 0,
      },
      false,
    ],
    [
      "foreign harness, no summary",
      { meta: { agentMeta: { agentHarnessId: "third-party" } }, successfulCronAdds: 0 },
      false,
    ],
  ] as const)(
    "uses only observable scheduling and tool activity (%s)",
    async (_label, runResult, flagged) => {
      runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text }], ...runResult });
      const result = await channelRun("telegram", "chat", { reply: { sessionKey: "main" } }).run();
      expectReplyText(result, flagged ? `${text}\n\n${note}` : text);
    },
  );

  it("does not infer a tool-free turn from a tool-free fallback result", async () => {
    runWithModelFallbackMock.mockImplementationOnce(async (params: RunWithModelFallbackParams) => ({
      result: await runFallbackModelAttempt(params, "anthropic", "claude", "rate_limit"),
      provider: "anthropic",
      model: "claude",
      attempts: [
        { provider: "openai", model: "gpt-5.5", error: "rate limited", reason: "rate_limit" },
      ],
    }));
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text }],
      meta: bundled,
      successfulCronAdds: 0,
    });
    const result = await channelRun("telegram", "chat", { reply: { sessionKey: "main" } }).run();
    expect(replyText(result)).toContain(text);
    expect(replyText(result)).not.toContain(note);
  });

  it("does not interpret zero parsed CLI calls as proof of no tool use", async () => {
    runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text }], meta: { toolSummary: noCalls } });
    const result = await channelRun("telegram", "chat", {
      run: { provider: "claude-cli", model: "opus-4.5" },
      reply: { sessionKey: "main", defaultModel: "claude-cli/opus-4.5" },
    }).run();
    expect(runCliAgentMock).toHaveBeenCalledTimes(1);
    expectReplyText(result, text);
  });

  it.each(["enabled session job", "unreadable store", "missing session key"] as const)(
    "leaves a confirmation alone without verified absence of a session job (%s)",
    async (store) => {
      if (store === "enabled session job") {
        loadCronStoreMock.mockResolvedValueOnce({
          version: 1,
          jobs: [{ id: "existing", enabled: true, sessionKey: "main" }],
        });
      } else if (store === "unreadable store") {
        loadCronStoreMock.mockRejectedValueOnce(new Error("store read failed"));
      }
      runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text }],
        meta: bundled,
        successfulCronAdds: 0,
      });
      const result = await channelRun("telegram", "chat", {
        reply: { sessionKey: store === "missing session key" ? undefined : "main" },
      }).run();
      if (store !== "missing session key") {
        expect(loadCronStoreMock).toHaveBeenCalled();
      }
      expectReplyText(result, text);
    },
  );
});

it("enforces fallback <final> tags", async () => {
  const fallback = async (params: RunWithModelFallbackParams) => ({
    result: await runFallbackModelAttempt(params, "google", "gemini-2.5-pro", "unknown"),
    provider: "google",
    model: "gemini-2.5-pro",
    attempts: [],
  });
  runEmbeddedAgentMock.mockResolvedValueOnce(replyResult("ok", {}));
  runWithModelFallbackMock.mockImplementationOnce(fallback);
  const result = await agentRun().run();
  expect(runEmbeddedAgentMock.mock.calls[0]?.[0]?.enforceFinalTag).toBe(true);
  expect(
    (Array.isArray(result) ? result : [result]).filter((payload) => payload?.text === "ok"),
  ).toHaveLength(1);
});

describe("runReplyAgent provider failures", () => {
  function createRun(defaultModel?: string) {
    return createBaseRun({
      context: { Provider: "telegram", MessageSid: "msg" },
      run: { messageProvider: "telegram", config: {}, thinkLevel: "low" },
      reply: defaultModel ? { defaultModel } : {},
    }).run();
  }

  it.each([
    {
      name: "transient HTTP",
      error:
        '521 <!DOCTYPE html><html lang="en-US"><head><title>Web server is down</title></head><body>Cloudflare</body></html>',
      expected: "The AI service is having trouble",
      defaultModel: undefined,
    },
    {
      name: "billing with overflow wording",
      error: "402 Payment Required: request token limit exceeded for this billing plan",
      expected: "billing problem",
      defaultModel: "anthropic/claude",
    },
  ])("classifies $name without a reply-layer retry", async ({ error, expected, defaultModel }) => {
    runEmbeddedAgentMock.mockRejectedValueOnce(new Error(error));
    const result = await createRun(defaultModel);
    const payload = Array.isArray(result) ? result[0] : result;
    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(payload?.text).toContain(expected);
    if (defaultModel) {
      expect(payload?.text).not.toContain("Context overflow");
    }
  });

  it.each([false, true])("handles retry-limit output (mediaOnly=%s)", async (mediaOnly) => {
    const mediaUrl = "https://example.test/image.png";
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [mediaOnly ? { mediaUrl } : { text: "reasoning", isReasoning: true }],
      meta: {
        error: { kind: "retry_limit", message: "429 Too Many Requests: rate limit exceeded" },
      },
    });
    const result = await createRun("anthropic/claude");
    const payload = Array.isArray(result) ? result[0] : result;
    if (mediaOnly) {
      expect(requireRecord(payload, "media-only retry-limit payload")).toMatchObject({ mediaUrl });
      expect(payload?.text).toBeUndefined();
    } else {
      expect(payload?.text).toContain("The AI service needs a short break");
    }
  });
});

it.each(["completed", "failed", "hidden"] as const)(
  "reports accepted visible work before final dispatch for a %s run",
  async (outcome) => {
    const { dispatchReplyFromConfig } = await import("./dispatch-from-config.js");
    const { createReplyDispatcher } = await import("./reply-dispatcher.js");
    const order: string[] = [];
    const visibleWork: VisibleWorkSession[][] = [];
    const visible = {
      runId: "visible-run",
      childSessionKey: "agent:main:dashboard:visible-work",
      sessionUrl: "https://openclaw.example/chat/main/visible-work",
      label: "Review",
    };
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Finished", ...(outcome === "failed" ? { isError: true } : {}) }],
      acceptedSessionSpawns: [
        { runId: "hidden-run", childSessionKey: "agent:main:subagent:hidden" },
        ...(outcome === "hidden" ? [] : [visible, { ...visible, runId: "duplicate-run" }]),
      ],
      meta: outcome === "failed" ? { error: { kind: "unknown", message: "Run failed" } } : {},
    });
    const storePath = path.join(rootDir, "sessions.sqlite");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: rootDir } },
      session: { store: storePath },
      plugins: { enabled: false },
    };
    const sessionEntry = sessionFixture();
    await replaceSessionEntry({ storePath, sessionKey: "agent:main:main" }, sessionEntry);
    const ctx = buildTestCtx({
      Body: "Start visible work",
      SessionKey: "agent:main:main",
      MessageSid: `visible-work-${outcome}`,
    });
    const dispatcher = createReplyDispatcher({
      deliver: async (_payload, info) => {
        order.push(info.kind);
      },
    });
    try {
      await dispatchReplyFromConfig({
        ctx,
        cfg,
        dispatcher,
        replyOptions: {
          onVisibleWorkSessions: (sessions) => {
            visibleWork.push([...sessions]);
            order.push("visible-work");
          },
        },
        replyResolver: async (_ctx, opts) =>
          createBaseRun({
            context: ctx,
            run: { config: cfg, sessionKey: ctx.SessionKey },
            reply: {
              opts,
              replyOperation: opts?.replyOperation,
              queueKey: ctx.SessionKey,
              sessionKey: ctx.SessionKey,
              storePath,
              sessionEntry,
              sessionStore: { "agent:main:main": sessionEntry },
            },
          }).run(),
      });
    } finally {
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }

    expect(visibleWork).toEqual(
      outcome === "hidden"
        ? []
        : [[{ sessionKey: visible.childSessionKey, url: visible.sessionUrl, label: "Review" }]],
    );
    expect(order).toEqual(outcome === "hidden" ? ["final"] : ["visible-work", "final"]);
  },
);

it("delivers a CLI reply after before_agent_run approves its deferred input (#216397)", async () => {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "policy-gate",
    hookName: "before_agent_run",
    handler: async () => ({ outcome: "pass" }),
    source: "test",
  });
  initializeGlobalHookRunner(registry);
  try {
    const { scope, reply } = await storedSession();
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "hello", idempotencyKey: "cli-gate:user" },
      target: { ...scope, sessionEntry: reply.sessionEntry },
    });
    let approvedWriter: string | undefined;
    runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      // The gate passed: the CLI runner commits the deferred input and its writer claim.
      await persistApprovedCliUserTurnTranscript(params);
      approvedWriter = loadSessionEntry(scope)?.activeWriterRunId;
      return replyResult("cli answer", {
        agentMeta: {
          provider: "claude-cli",
          model: "opus-4.5",
          sessionId: "native-session",
          cliSessionBinding: { sessionId: "native-session" },
        },
      });
    });
    const testRun = channelRun("telegram", "chat", {
      run: { provider: "claude-cli", model: "opus-4.5" },
      followup: { userTurnTranscriptRecorder: recorder },
      reply: { ...reply, defaultModel: "claude-cli/opus-4.5" },
    });

    const result = await testRun.run();

    expect(approvedWriter).toBeDefined();
    expectReplyText(result, "cli answer");
    // Native continuity settles under the same writer fence.
    expect(loadSessionEntry(scope)?.cliSessionBindings?.["claude-cli"]?.sessionId).toBe(
      "native-session",
    );
  } finally {
    resetGlobalHookRunner();
  }
});
