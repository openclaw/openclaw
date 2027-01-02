import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig, type OpenClawConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import {
  loadExactSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { readDescendantSubagentFallbackReply } from "../../../cron/isolated-agent/subagent-followup.js";
import { callGateway } from "../../../gateway/call.js";
import { getAgentEventLifecycleGeneration, onAgentEvent } from "../../../infra/agent-events.js";
import {
  onTrustedInternalDiagnosticEvent,
  runWithSubagentDiagnostics,
} from "../../../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { onSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { buildAgentRunTerminalOutcome } from "../../agent-run-terminal-outcome.js";
import type { deliverAgentCommandResult } from "../../command/delivery.js";
import { createAgentCommandLifecycle } from "../../command/lifecycle.js";
import { startEmbeddedAttemptDiagnostics } from "../../embedded-agent-runner/run/attempt-setup.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent-runner/types.js";
import { createHarnessAttemptParams } from "../../harness/selection.test-support.js";
import { createRequesterYieldCallback } from "../../openclaw-tools.requester-yield.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import "../spawn/subagent-spawn-model.mocks.shared.js";
import { createSubagentRunParams } from "../../subagent-test-fixtures.test-helpers.js";
import { createSessionsYieldTool } from "../../tools/sessions-yield-tool.js";
import { testing as subagentAnnounceDeliveryTesting } from "../announce/subagent-announce-delivery.test-support.js";
import {
  announceTesting as subagentAnnounceTesting,
  outputTesting as subagentAnnounceOutputTesting,
} from "../announce/subagent-announce-overrides.test-support.js";
import { maybeWakeRequesterAfterAllChildrenSettled } from "../announce/subagent-announce.requester-settle-wake.js";
import { SessionFollowupCompletion } from "../completion/session-followup-completion.js";
import * as completionStore from "../completion/subagent-completion-admission.store.js";
import { registerRequesterFinalAttachment } from "../requester-final-attachment.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { buildScopedSubagentRunReadIndexFromRuns } from "./subagent-registry-queries.js";
import { resolveSubagentYieldWaitSource } from "./subagent-registry-read.js";
import * as requesterYield from "./subagent-registry-requester-yield.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import {
  createExternalRequesterSessionEntry,
  type GatewayRequest,
  type SessionStoreEntry,
} from "./subagent-registry.lifecycle-fixture.test-support.js";
import { createLifecycleWaits } from "./subagent-registry.lifecycle-waits.test-support.js";
import {
  createRequesterYieldTool,
  registerRequesterWakeReceiptBoundaryTests,
  visibleChild,
} from "./subagent-registry.requester-wake-receipts.test-support.js";
import {
  createGatewayContext,
  createRequesterWakeSessionFixture,
  expectLargeRequesterWakeFindings,
  holdRequesterWakeResponses,
  prepareLargeRequesterWakeFixture,
} from "./subagent-registry.requester-wake-session.test-support.js";
import { registerRequesterWakeSettlementBoundaryTests } from "./subagent-registry.requester-wake-settlement.test-support.js";
import * as registry from "./subagent-registry.test-helpers.js";
import { holdLiveRequesterTurns } from "./subagent-requester-turn-liveness.test-support.js";

const MAIN_REQUESTER_SESSION_KEY = "agent:main:main";

type GatewayDeliveryStatus = NonNullable<
  Awaited<ReturnType<typeof deliverAgentCommandResult>>["deliveryStatus"]
>;

type GatewayResponse = {
  status?: string;
  runId?: string;
  messages?: Array<Record<string, unknown>>;
  result?: Partial<EmbeddedAgentRunResult> & { deliveryStatus?: Partial<GatewayDeliveryStatus> };
};

let lifecycleHandler: Parameters<typeof onAgentEvent>[0] | undefined;
let agentCallGates = new Map<string, Promise<void>>();
let releaseAgentCallGate: (() => void) | undefined;
let agentCallObserved = createDeferred();
let chatHistoryBySessionKey = new Map<string, Array<Record<string, unknown>>>();
let sessionStore: Record<string, SessionStoreEntry> = {};
let sessionStorePath: string;
let rejectNextRequesterWake = false;
let rejectNextRequesterWakePersistence = false;
let armRequesterWakePersistenceFailure = false;
let emptyGatedAgentReply = false;
let releaseWakeReceipts: (() => void) | undefined;

const sendMessageMock = vi.fn<typeof import("../../../infra/outbound/message.js").sendMessage>(
  async () => ({
    channel: "discord",
    to: "user-1",
    via: "direct",
    mediaUrl: null,
    result: { messageId: "unexpected-fallback" },
  }),
);

const callGatewayMock = vi.fn(async (request: GatewayRequest): Promise<GatewayResponse> => {
  if (request.method === "agent.wait") {
    return { status: "pending" };
  }
  if (request.method === "chat.history") {
    return { messages: chatHistoryBySessionKey.get(request.params?.sessionKey ?? "") ?? [] };
  }
  if (request.method === "agent") {
    agentCallObserved.resolve();
    agentCallObserved = createDeferred();
    return {
      result: {
        payloads: [{ text: "completion delivered" }],
        meta: { durationMs: 1, finalAssistantVisibleText: "completion delivered" },
        deliveryStatus: { status: "sent", resultCount: 1 },
      },
    };
  }
  return {};
});

const loadConfigMock = vi.mocked(getRuntimeConfig);

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../../../infra/agent-events.js", { spy: true });
// mock-isolation: Requester-wake tests supply registries without discovering installed plugins.
vi.mock("../../runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../../plugins/registry-empty.js");
  const loadRegistry = vi.fn<
    typeof import("../../runtime-plugins.js").loadAgentRuntimePluginRegistryHandle
  >(() => createEmptyPluginRegistry());
  return {
    loadAgentRuntimePluginRegistryHandle: loadRegistry,
    loadAgentRuntimePluginRegistryHandleAsync: async (...args: Parameters<typeof loadRegistry>) =>
      loadRegistry(...args),
  };
});
vi.mock("../announce/subagent-announce.requester-settle-wake.js", { spy: true });

const { maybeWakeRequesterAfterAllChildrenSettled: wakeRequester } = await vi.importActual<
  typeof import("../announce/subagent-announce.requester-settle-wake.js")
>("../announce/subagent-announce.requester-settle-wake.js");

vi.mock("../../../config/sessions.js", async () => ({
  ...(await import("../../../config/sessions/targets.js")),
  ...(await import("../../../config/sessions/main-session.js")),
  loadSessionStore: vi.fn(() => sessionStore),
  resolveAgentIdFromSessionKey: (key: string) => key.match(/^agent:([^:]+)/)?.[1] ?? "main",
  resolveSessionStorePathCore: () => sessionStorePath,
  resolveMainSessionKey: () => MAIN_REQUESTER_SESSION_KEY,
  updateSessionStore: vi.fn(),
}));

vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>()),
  loadSessionEntry: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  patchSessionEntryCore: async (
    ...[scope, update, options = {}]: Parameters<
      typeof import("../../../config/sessions/session-accessor.js").patchSessionEntryCore
    >
  ) => {
    const entry = sessionStore[scope.sessionKey];
    if (!entry) {
      return null;
    }
    const patch = await update(entry, { existingEntry: { ...entry } });
    if (patch === null || options.shouldCommit?.() === false) {
      return entry;
    }
    options.assertCommitAllowed?.();
    const updated = options.replaceEntry
      ? (patch as import("../../../config/sessions/types.js").SessionEntry)
      : { ...entry, ...patch };
    sessionStore[scope.sessionKey] = updated;
    return updated;
  },
  listSessionEntriesReadOnly: () =>
    Object.entries(sessionStore).map(([sessionKey, entry]) => ({ sessionKey, entry })),
}));

vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));

// mock-isolation: Wake fixtures supply requester depth without opening a session database.
vi.mock("../spawn/subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
  getSubagentDepthFromSessionStoreInWorker: async () => 0,
}));

describe("requester settle wake product flow", () => {
  let previousFastTestEnv: string | undefined;
  let testState: OpenClawTestState;
  let settleRootWork: ReturnType<typeof observeRootWork>;
  const { flushAsync, waitForRun, waitForDeliveredCleanup } = createLifecycleWaits(
    MAIN_REQUESTER_SESSION_KEY,
  );
  const flushOwnedWork = async () => {
    await flushAsync();
    await settleRootWork(true);
  };

  beforeEach(async () => {
    testState = await createOpenClawTestState({ scenario: "minimal", applyEnv: true });
    sessionStorePath = testState.statePath("agents", "main", "sessions", "sessions.json");
    previousFastTestEnv = process.env.OPENCLAW_TEST_FAST;
    process.env.OPENCLAW_TEST_FAST = "1";
    const config: OpenClawConfig = {
      agents: {
        defaults: { model: "openai/gpt-6-astra", subagents: { archiveAfterMinutes: 0 } },
        entries: { main: {}, research: {} },
      },
      session: { mainKey: "main", scope: "per-sender" },
    };
    setRuntimeConfigSnapshot(config);
    loadConfigMock.mockReset().mockReturnValue(config);
    callGatewayMock.mockClear();
    vi.mocked(callGateway).mockImplementation(callGatewayMock as typeof callGateway);
    vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReset();
    vi.mocked(onAgentEvent).mockImplementation((handler) => {
      lifecycleHandler = handler;
      return () => {};
    });
    agentCallGates = new Map();
    agentCallObserved = createDeferred();
    chatHistoryBySessionKey = new Map();
    rejectNextRequesterWake = false;
    rejectNextRequesterWakePersistence = false;
    armRequesterWakePersistenceFailure = false;
    emptyGatedAgentReply = false;
    sendMessageMock.mockClear();
    sessionStore = {
      [MAIN_REQUESTER_SESSION_KEY]: createExternalRequesterSessionEntry(),
    };
    await replaceSessionEntry(
      { storePath: sessionStorePath, sessionKey: MAIN_REQUESTER_SESSION_KEY },
      sessionStore[MAIN_REQUESTER_SESSION_KEY]!,
    );
    vi.useFakeTimers();
    settleRootWork = observeRootWork();
    const settle = completionStore.mutateRequesterCompletionBatch;
    vi.spyOn(completionStore, "mutateRequesterCompletionBatch").mockImplementation(
      async (params) => {
        if (params.operation.kind === "settle" && rejectNextRequesterWakePersistence) {
          rejectNextRequesterWakePersistence = false;
          throw new Error("database is locked");
        }
        return settle(params);
      },
    );
    vi.mocked(maybeWakeRequesterAfterAllChildrenSettled).mockImplementation(async (params) => {
      if (rejectNextRequesterWake) {
        rejectNextRequesterWake = false;
        rejectNextRequesterWakePersistence = armRequesterWakePersistenceFailure;
        armRequesterWakePersistenceFailure = false;
        throw new Error("requester wake rejected before attempt admission");
      }
      return await wakeRequester(params);
    });
    subagentAnnounceTesting.setDepsForTest({
      callGateway: callGatewayMock as typeof import("../../../gateway/call.js").callGateway,
      getRuntimeConfig: loadConfigMock,
    });
    subagentAnnounceDeliveryTesting.setDepsForTest({
      sendMessage: sendMessageMock,
      callGateway: callGatewayMock as typeof import("../../../gateway/call.js").callGateway,
      getRuntimeConfig: loadConfigMock,
      loadSessionEntry: ({ sessionKey }) => sessionStore[sessionKey],
      getRequesterSessionActivity: (requesterSessionKey: string) => ({
        sessionId: sessionStore[requesterSessionKey]?.sessionId,
        target: captureSessionTarget({
          storeScope: sessionStorePath,
          sessionKey: requesterSessionKey,
          incarnation: sessionStore[requesterSessionKey]?.sessionId,
        }),
        isActive: false,
      }),
    });
    subagentAnnounceOutputTesting.setDepsForTest({
      callGateway: callGatewayMock as typeof import("../../../gateway/call.js").callGateway,
      getRuntimeConfig: loadConfigMock,
      readSubagentSessionEntry: (_storePath, sessionKey) => sessionStore[sessionKey],
      resolveSessionStorePathCore: () => sessionStorePath,
    });
    holdRequesterWakeResponses(agentCallGates, () => emptyGatedAgentReply);
  });

  afterEach(async () => {
    releaseAgentCallGate?.();
    releaseAgentCallGate = undefined;
    releaseWakeReceipts?.();
    releaseWakeReceipts = undefined;
    try {
      try {
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        await settleRootWork();
      }
    } finally {
      lifecycleHandler = undefined;
      subagentAnnounceDeliveryTesting.setDepsForTest();
      subagentAnnounceOutputTesting.setDepsForTest();
      subagentAnnounceTesting.setDepsForTest();
      await registry.resetSubagentRegistryForTests({ persist: false });
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (previousFastTestEnv === undefined) {
        delete process.env.OPENCLAW_TEST_FAST;
      } else {
        process.env.OPENCLAW_TEST_FAST = previousFastTestEnv;
      }
      await testState.cleanup();
      clearRuntimeConfigSnapshot();
    }
  });

  const getAgentCalls = () =>
    (callGatewayMock.mock.calls as [GatewayRequest][])
      .map(([request]) => request)
      .filter((request) => request.method === "agent");

  const getRequesterWakeCalls = () =>
    getAgentCalls().filter((request) =>
      request.params?.idempotencyKey?.startsWith("announce:requester-settle:"),
    );

  const waitForAgentCallCount = async (expectedCount: number) => {
    while (getAgentCalls().length < expectedCount) {
      await agentCallObserved.promise;
    }
  };

  const { prepareChildSession, spawnVisibleChild, settleTurn } = createRequesterWakeSessionFixture({
    requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
    getSessionStore: () => sessionStore,
    getSessionStorePath: () => sessionStorePath,
  });

  const activateRegistry = async (context = createGatewayContext()) => {
    await registry.initSubagentRegistry();
    await registry.activateSubagentRegistry(() => context);
    return context;
  };

  const emitCompleted = (
    runId: string,
    childSessionKey: string,
    text: string,
    modelRouteChange?: string,
  ) => {
    chatHistoryBySessionKey.set(childSessionKey, [{ role: "assistant", content: text }]);
    if (!lifecycleHandler) {
      throw new Error("Fixture lifecycle listener was not registered before completion");
    }
    lifecycleHandler({
      stream: "lifecycle",
      runId,
      seq: 1,
      ts: Date.now(),
      sessionKey: childSessionKey,
      data: {
        phase: "end",
        endedAt: Date.now(),
        terminalReply: {
          disposition: "visible",
          text,
          ...(modelRouteChange ? { modelRouteChange } : {}),
        },
      },
    });
  };

  const requesterFixture = {
    requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
    prepareChildSession,
    spawnVisibleChild,
    settleTurn,
    getFixture: () => ({ testState, sessionStore, sessionStorePath }),
    createGatewayContext,
    getLifecycleHandler: () => lifecycleHandler,
    emitCompleted,
    flushOwnedWork,
    waitForDeliveredCleanup,
    waitForAgentCallCount,
    getRequesterWakeCalls,
    getAgentCalls,
    wakeRequester,
  };

  it.each(["lifecycle", "agent.wait"] as const)(
    "parents a requester wake to the finished built-in run after its harness scope exits (%s)",
    async (source) => {
      const child = visibleChild("trace");
      await activateRegistry();
      const requesterTurnRunId = "requester-yield";
      const terminal = createDeferred<GatewayResponse>();
      const spawn = () => spawnVisibleChild({ ...child, requesterTurnRunId });
      if (source === "agent.wait") {
        const dispatch = callGatewayMock.getMockImplementation()!;
        await callGatewayMock.withImplementation(
          async (request) =>
            request.method === "agent.wait" ? terminal.promise : dispatch(request),
          spawn,
        );
        expect(callGatewayMock).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "agent.wait",
            params: expect.objectContaining({ runId: child.runId }),
          }),
        );
        chatHistoryBySessionKey.set(child.childSessionKey, [
          {
            role: "assistant",
            content: "attempt failed",
            stopReason: "stop",
            __openclaw: { runId: child.runId },
          },
        ]);
      } else {
        await spawn();
      }
      await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, requesterTurnRunId).execute(
        "yield",
        {},
      );
      await settleTurn(requesterTurnRunId, [child], true);
      const { onAgentEvent: subscribe } = await vi.importActual<
        typeof import("../../../infra/agent-events.js")
      >("../../../infra/agent-events.js");
      if (!lifecycleHandler) {
        throw new Error("Missing registry listener");
      }
      onTestFinished(subscribe(lifecycleHandler));
      const completed: DiagnosticTraceContext[] = [];
      onTestFinished(
        onTrustedInternalDiagnosticEvent((event) => {
          if (event.type === "run.completed" && event.runId === child.runId && event.trace) {
            completed.push(event.trace);
          }
        }),
      );
      const wakes: DiagnosticTraceContext[] = [];
      const dispatch = callGatewayMock.getMockImplementation()!;
      const admission = prepareSystemAgentRunAdmission(
        getRuntimeConfig(),
        child.runId,
        "main",
        "settle-test",
      );
      onTestFinished(() => admission.close());
      const attempt = createHarnessAttemptParams(await admission.admit("embedded"));
      const active = createReplyOperation({
        sessionKey: MAIN_REQUESTER_SESSION_KEY,
        sessionId: "sess-main",
        resetTriggered: false,
        target: captureSessionTarget({
          sessionKey: MAIN_REQUESTER_SESSION_KEY,
          storeScope: sessionStorePath,
          agentId: "main",
          incarnation: "sess-main",
        }),
      });
      onTestFinished(() => active.complete());
      const queued = createDeferred();
      onTestFinished(
        onSessionLifecycleEvent((event) => {
          if (
            event.reason === "agent.input.queued" &&
            event.sessionKey === MAIN_REQUESTER_SESSION_KEY
          ) {
            queued.resolve();
          }
        }),
      );
      await callGatewayMock.withImplementation(
        async (request) => {
          if (
            request.method === "agent" &&
            request.params?.idempotencyKey?.startsWith("announce:requester-settle:")
          ) {
            wakes.push(createDiagnosticTraceContextFromActiveScope());
          }
          return dispatch(request);
        },
        async () => {
          await runWithSubagentDiagnostics(
            (runId) => runId === child.runId,
            async () => {
              runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () => {
                startEmbeddedAttemptDiagnostics(attempt).emitCompleted(
                  source === "agent.wait" ? "error" : "completed",
                );
              });
              const lifecycle = createAgentCommandLifecycle({
                runId: child.runId,
                lifecycleGeneration: getAgentEventLifecycleGeneration,
                startedAt: Date.now(),
                state: { lifecycleEnded: false, lifecycleFinishing: false },
              });
              if (source === "agent.wait") {
                lifecycle.emitBasicError(new Error("attempt failed"));
              } else {
                lifecycle.emitEnd({
                  outcome: buildAgentRunTerminalOutcome({ status: "ok" }),
                  metadata: { terminalReply: { disposition: "visible", text: "done" } },
                });
              }
            },
          );
          if (source === "agent.wait") {
            const result = {
              status: "error",
              error: "attempt failed",
              startedAt: Date.now(),
              endedAt: Date.now(),
              terminalReply: { disposition: "visible", text: "attempt failed" },
            };
            terminal.resolve(result);
          }
          await queued.promise;
          expect(wakes).toHaveLength(0);
          active.complete();
          await flushOwnedWork();
        },
      );
      expect(completed).toHaveLength(1);
      expect(wakes).toMatchObject([
        { traceId: completed[0]!.traceId, parentSpanId: completed[0]!.spanId },
      ]);
    },
  );

  it.each(["six-child DM batch", "nested three-child completion"])(
    "delivers a %s with execution-identity collection enabled",
    async (scenario) => {
      const { cfg, requesterSessionKey, fixture, children } =
        await prepareLargeRequesterWakeFixture(
          { sessionStore, sessionStorePath },
          scenario === "nested three-child completion",
        );
      const { waitForDeliveredCleanup: waitForBatchCleanup } =
        createLifecycleWaits(requesterSessionKey);
      const admittedRunIds: string[] = [];
      const admissionErrors: string[] = [];
      const ordinaryGatewayCall = callGatewayMock.getMockImplementation()!;
      await callGatewayMock.withImplementation(
        async (request) => {
          if (request.method === "agent") {
            const runId = request.params?.idempotencyKey ?? "";
            const admission = prepareSystemAgentRunAdmission(cfg, runId, "main", "settle-test");
            try {
              const admitted = await admission.admit("embedded");
              expect(admitted.executionIdentityToken?.runId).toBe(runId);
              admittedRunIds.push(runId);
            } catch (error) {
              admissionErrors.push(String(error));
              throw error;
            } finally {
              admission.close();
            }
          }
          return ordinaryGatewayCall(request);
        },
        async () => {
          const turnId = "requester-batch";
          for (const child of children) {
            await fixture.spawnVisibleChild({ ...child, requesterTurnRunId: turnId });
          }
          if (children.length > 1) {
            await createRequesterYieldTool(requesterSessionKey, turnId).execute("yield", {});
          }
          const settled = await fixture.settleTurn(turnId, children, children.length > 1);
          expect(settled.requesterContinuationSettled).toBe(children.length > 1 || undefined);
          for (const [index, child] of children.entries()) {
            emitCompleted(child.runId, child.childSessionKey, `findings ${index}`);
          }
          await flushOwnedWork();
          expect(admissionErrors).toEqual([]);
          expect(admittedRunIds).toHaveLength(1);
          for (const child of children) {
            await waitForBatchCleanup(child.runId);
          }
          expectLargeRequesterWakeFindings(getAgentCalls().at(-1), children.length);
          await registry.testing.sweepOnceForTests();
          await flushOwnedWork();
          expect(admittedRunIds).toHaveLength(1);
        },
      );
    },
  );

  registerRequesterWakeReceiptBoundaryTests({
    ...requesterFixture,
    sendMessageMock,
    setEmptyReply: (value) => {
      emptyGatedAgentReply = value;
    },
    setWakeRefusal: (wake, persistence) => {
      rejectNextRequesterWake = wake;
      armRequesterWakePersistenceFailure = persistence;
    },
    holdAgentCall: (sessionKey) => {
      agentCallGates.set(
        sessionKey,
        new Promise<void>((resolve) => {
          releaseAgentCallGate = resolve;
        }),
      );
    },
    releaseAgentCall: (sessionKey) => {
      agentCallGates.delete(sessionKey);
      releaseAgentCallGate?.();
    },
    onReceiptsHeld: (release) => {
      releaseWakeReceipts = release;
    },
  });

  it.each([
    { runtime: "cli", attachRequesterFinal: false },
    { runtime: "native", attachRequesterFinal: false },
    { runtime: "cli", attachRequesterFinal: true },
  ] as const)(
    "preserves serial continuation without replaying an accepted wave ($runtime, requester final=$attachRequesterFinal)",
    async ({ runtime, attachRequesterFinal }) => {
      vi.setSystemTime(100_000);
      await activateRegistry();
      const alpha = visibleChild("serial-alpha");
      const beta = visibleChild("serial-beta");
      const yieldTurn = async (requesterTurnRunId: string, accepted: (typeof alpha)[]) => {
        const result = await createRequesterYieldTool(
          MAIN_REQUESTER_SESSION_KEY,
          requesterTurnRunId,
        ).execute(`yield-${requesterTurnRunId}`, {});
        expect(result).toMatchObject({
          details: { status: accepted.length > 0 ? "yielded" : "nothing_pending" },
        });
        if (runtime === "native") {
          const harnessSelection = await import("../../harness/selection.js");
          const { runEmbeddedAttemptWithBackend } =
            await import("../../embedded-agent-runner/run/backend.js");
          const { makeEmbeddedRunnerAttempt } =
            await import("../../test-helpers/embedded-agent-runner-e2e-fixtures.js");
          const { makeTerminalInput } =
            await import("../../embedded-agent-runner/run/terminal-resolution.test-support.js");
          const { resolveEmbeddedRunTerminal } =
            await import("../../embedded-agent-runner/run/terminal-resolution.js");
          const { AuthStorage, ModelRegistry } = await import("../../sessions/index.js");
          const admission = prepareSystemAgentRunAdmission(
            {},
            requesterTurnRunId,
            "main",
            "serial-requester-wake-test",
          );
          const harnessAttempt = vi.spyOn(harnessSelection, "runAgentHarnessAttempt");
          try {
            harnessAttempt.mockResolvedValue(
              makeEmbeddedRunnerAttempt({
                agentHarnessId: "codex",
                yieldDetected: true,
                acceptedSessionSpawns: accepted,
              }),
            );
            const admittedRunContext = await admission.admit("embedded");
            const runParams = {
              sessionId: "sess-main",
              sessionKey: MAIN_REQUESTER_SESSION_KEY,
              agentId: "main",
              runId: requesterTurnRunId,
              admittedRunContext,
            };
            const input = makeTerminalInput({ runParams });
            const authStorage = AuthStorage.inMemory();
            const attempt = await runEmbeddedAttemptWithBackend({
              ...runParams,
              agentDir: input.runParams.agentDir,
              workspaceDir: input.runParams.workspaceDir,
              prompt: input.runParams.prompt,
              timeoutMs: input.runParams.timeoutMs,
              sessionFile: "/tmp/serial-requester-wake-test/session.jsonl",
              provider: input.provider,
              modelId: input.modelId,
              model: {
                id: input.modelId,
                name: input.modelId,
                api: "openai-responses",
                provider: input.provider,
                baseUrl: "https://example.invalid",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16_000,
                maxTokens: 2_048,
              },
              authStorage,
              authProfileStore: input.attemptAuthProfileStore,
              modelRegistry: ModelRegistry.inMemory(authStorage),
              thinkLevel: "off",
            });
            const terminal = await resolveEmbeddedRunTerminal(
              makeTerminalInput({ attempt, runParams, agentHarnessId: "codex" }),
            );
            expect(terminal.action).toBe("complete");
            if (terminal.action !== "complete") {
              throw new Error("yielded native requester did not complete its turn");
            }
            const { settleRequesterRun } = await import("../../requester-run-settlement.js");
            await settleRequesterRun(runParams, terminal.result, admission.assertSourceCurrent);
            for (const child of accepted) {
              expect(registry.getSubagentRunByRunId(child.runId)).toMatchObject({
                requesterTurnRunId: undefined,
                requesterSettleWake: {
                  requesterYieldBatch: true,
                  batchRunIds: accepted.map((spawn) => spawn.runId).toSorted(),
                },
              });
            }
            expect(terminal.result.meta.yielded).toBe(true);
            expect(terminal.result.requesterContinuationSettled).toBe(true);
            expect(terminal.result.acceptedSessionSpawns).toEqual(accepted);
            expect(terminal.result.payloads ?? []).toEqual([]);
            return terminal.result;
          } finally {
            harnessAttempt.mockRestore();
            admission.close();
          }
        }
        return settleTurn(requesterTurnRunId, accepted, accepted.length > 0);
      };
      const ordinaryGatewayCall = callGatewayMock.getMockImplementation()!;
      let firstWakeReturned = false;
      let visibleFinals = 0;
      const initialRequesterTurnRunId = "requester-serial-initial";
      const append = vi.fn(() => true);
      const attachment = attachRequesterFinal
        ? registerRequesterFinalAttachment({
            requesterAgentId: "main",
            requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
            requesterSessionId: "sess-main",
            requesterTurnRunId: initialRequesterTurnRunId,
            lifecycleGeneration: getAgentEventLifecycleGeneration(),
            timeoutMs: 600_000,
            append,
          })
        : undefined;
      try {
        await callGatewayMock.withImplementation(
          async (request) => {
            if (
              request.method !== "agent" ||
              !request.params?.idempotencyKey?.startsWith("announce:requester-settle:")
            ) {
              return await ordinaryGatewayCall(request);
            }
            if (!firstWakeReturned) {
              const requesterTurnRunId = request.params.idempotencyKey;
              const firstEndedAt = registry.getSubagentRunByRunId(alpha.runId)?.execution.endedAt;
              expect(firstEndedAt).toEqual(expect.any(Number));
              vi.setSystemTime(firstEndedAt! + 1);
              await spawnVisibleChild({ ...beta, requesterTurnRunId });
              expect(registry.getSubagentRunByRunId(beta.runId)?.createdAt).toBeGreaterThan(
                firstEndedAt!,
              );
              const result = await yieldTurn(requesterTurnRunId, [beta]);
              firstWakeReturned = true;
              return { runId: requesterTurnRunId, status: "ok", result };
            }
            visibleFinals += 1;
            return ordinaryGatewayCall(request);
          },
          async () => {
            await spawnVisibleChild({ ...alpha, requesterTurnRunId: initialRequesterTurnRunId });
            await yieldTurn(initialRequesterTurnRunId, [alpha]);
            attachment?.releaseProvisional();
            emitCompleted(alpha.runId, alpha.childSessionKey, "alpha findings");
            await flushOwnedWork();
            await vi.waitFor(() => {
              expect(firstWakeReturned).toBe(true);
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(getRequesterWakeCalls()).toHaveLength(1);
            expect(visibleFinals).toBe(0);
            expect(append).not.toHaveBeenCalled();
            expect(
              buildScopedSubagentRunReadIndexFromRuns(
                subagentRuns,
                MAIN_REQUESTER_SESSION_KEY,
                "main",
              ).countActiveDescendantRuns(MAIN_REQUESTER_SESSION_KEY),
            ).toBe(1);
            expect(registry.getSubagentRunByRunId(beta.runId)).toMatchObject({
              requesterTurnRunId: undefined,
              requesterSettleWake: {
                batchRunIds: [beta.runId],
                requesterYieldBatch: true,
              },
            });
            emitCompleted(beta.runId, beta.childSessionKey, "beta findings");
            await flushOwnedWork();
            await vi.advanceTimersByTimeAsync(151_000);
            await registry.testing.sweepOnceForTests();
            await vi.advanceTimersByTimeAsync(0);
            await flushOwnedWork();
            for (const child of [alpha, beta]) {
              await waitForDeliveredCleanup(child.runId);
            }
            expect(
              getRequesterWakeCalls().map(
                (request) => request.params?.inputProvenance?.sourceSessionKey,
              ),
            ).toEqual([alpha.childSessionKey, beta.childSessionKey]);
            expect(visibleFinals).toBe(1);
            expect(sendMessageMock).not.toHaveBeenCalled();
            expect(
              buildScopedSubagentRunReadIndexFromRuns(
                subagentRuns,
                MAIN_REQUESTER_SESSION_KEY,
                "main",
              ).countActiveDescendantRuns(MAIN_REQUESTER_SESSION_KEY),
            ).toBe(0);
            if (attachRequesterFinal) {
              expect(append).toHaveBeenCalledExactlyOnceWith("completion delivered");
            }
          },
        );
      } finally {
        attachment?.revoke();
      }
    },
  );

  it.each([
    { archiveAfterMinutes: 1, retiredAfterMs: 60_000, restart: false },
    { archiveAfterMinutes: 0, retiredAfterMs: 5 * 60_000 + 1, restart: true },
  ])(
    "keeps a cron run's delete-cleanup child readable after its settle wake (archive=$archiveAfterMinutes, restart=$restart)",
    async ({ archiveAfterMinutes, retiredAfterMs, restart }) => {
      vi.setSystemTime(100_000);
      const cronRunSessionKey = "agent:main:cron:job-spawn-only:run:sess-cron";
      const child = { runId: "run-cron-child", childSessionKey: "agent:main:subagent:cron-child" };
      const cfg = loadConfigMock();
      loadConfigMock.mockReturnValue({
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: { ...cfg.agents?.defaults, subagents: { archiveAfterMinutes } },
        },
      });
      sessionStore[cronRunSessionKey] = { sessionId: "sess-cron", updatedAt: 1 };
      await replaceSessionEntry(
        { storePath: sessionStorePath, sessionKey: cronRunSessionKey },
        sessionStore[cronRunSessionKey],
      );
      const context = await activateRegistry();
      const sessionEntry = await prepareChildSession(child.childSessionKey, "sess-cron-child");
      await registry.registerSubagentRun(
        createSubagentRunParams({
          ...child,
          sessionEntry,
          requesterSessionKey: cronRunSessionKey,
          requesterDisplayKey: "cron",
          cleanup: "delete",
          expectsCompletionMessage: true,
        }),
      );

      emitCompleted(child.runId, child.childSessionKey, "CRON CHILD ANSWER");
      await flushOwnedWork();
      await vi.waitFor(() => {
        expect(maybeWakeRequesterAfterAllChildrenSettled).toHaveBeenCalledWith(
          expect.objectContaining({
            settledEntry: expect.objectContaining({ runId: child.runId }),
          }),
        );
        expect(registry.getSubagentRunByRunId(child.runId)?.requesterSettleWake).toBeUndefined();
      });
      await flushOwnedWork();
      chatHistoryBySessionKey.delete(child.childSessionKey);
      if (restart) {
        await registry.resetSubagentRegistryForTests({ persist: false });
        await activateRegistry(context);
        await flushOwnedWork();
      }

      await expect(
        readDescendantSubagentFallbackReply({ sessionKey: cronRunSessionKey, runStartedAt: 0 }),
      ).resolves.toBe("CRON CHILD ANSWER");
      expect(getAgentCalls()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(retiredAfterMs);
      await flushOwnedWork();
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(registry.getSubagentRunByRunId(child.runId)).toBeUndefined();
      expect(getAgentCalls()).toHaveLength(0);
    },
  );

  const lastWakeOutcomes = ["missed", "quiet", "retired", "consumed"] as const;
  it.each(lastWakeOutcomes)("settles its last %s wake", async (outcome) => {
    await activateRegistry();
    const runId = "requester-yield";
    const scope = { storePath: sessionStorePath, sessionKey: MAIN_REQUESTER_SESSION_KEY };
    const first = visibleChild("first");
    const last = visibleChild("last");
    const signal = new AbortController().signal;
    const release = vi.fn();
    const delivered = vi.fn();
    const completion = SessionFollowupCompletion.bind({
      runId,
      targetSessionKey: scope.sessionKey,
      custody: { signal, assertCurrent: () => signal.throwIfAborted(), release },
    });
    completion.markAccepted(runId);
    const delivery = completion.take().then((reply) => {
      delivered(reply);
      completion.close();
    });
    onTestFinished(async () => {
      completion.close();
      await delivery.catch(() => {});
    });
    for (const child of [first, last]) {
      await spawnVisibleChild({ ...child, requesterTurnRunId: runId });
    }
    await createRequesterYieldTool(scope.sessionKey, runId).execute("yield", {});
    await settleTurn(runId, [first, last], true);
    expect(await completion.settle(runId, { status: "ok", yielded: true })).toEqual({
      kind: "yielded",
    });
    completion.finishExecution(runId);
    await flushOwnedWork();
    await replaceSessionEntry(scope, {
      ...sessionStore[scope.sessionKey]!,
      lifecycleRunId: runId,
      endedAt: Date.now(),
    });
    const commit = createDeferred();
    onTestFinished(() => commit.resolve());
    if (outcome === "quiet" || outcome === "consumed") {
      vi.mocked(maybeWakeRequesterAfterAllChildrenSettled).mockImplementation(
        async ({ settledEntry, completeBatch, recordRequesterDelivery }) => {
          const batch = [settledEntry];
          if (outcome === "consumed") {
            await recordRequesterDelivery!(
              batch,
              { state: "consumed", runId: "intermediate-turn", at: Date.now() },
              () => {},
            );
            await commit.promise;
          }
          await completeBatch(
            batch,
            settledEntry.requesterSettleWake?.rearmGeneration,
            outcome === "consumed" ? { delivered: false, path: "none" } : undefined,
          );
          return false;
        },
      );
    }
    for (const child of [first, last]) {
      if (outcome === "retired" || (outcome === "consumed" && child === last)) {
        await registry.markSubagentRunTerminated({
          runId: child.runId,
          reason: "killed",
          suppressTaskDelivery: true,
        });
        if (child === last && outcome === "retired") {
          const stopped = registry.getSubagentRunByRunId(child.runId)!;
          await registry.addSubagentRunForTests({
            ...stopped,
            requesterSettleWake: {
              ...stopped.requesterSettleWake!,
              pauseNotice: { acknowledgment: "Waiting for direction" },
            },
          });
          expect(registry.getSubagentRunByRunId(child.runId)?.requesterSettleWake).toMatchObject({
            requesterYieldBatch: true,
            requesterRunId: runId,
            pauseNotice: { acknowledgment: "Waiting for direction" },
          });
        }
        await registry.retireSubagentObligations(
          registry.getSubagentRunByRunId(child.runId)!,
          () => {},
          { requesterNotified: true },
        );
        expect(registry.getSubagentRunByRunId(child.runId)?.requesterSettleWake).toBeUndefined();
        if (outcome === "consumed") {
          expect(registry.getSubagentRunByRunId(first.runId)?.requesterSettleWake).toBeDefined();
          expect(delivered).not.toHaveBeenCalled();
          commit.resolve();
        }
      } else {
        rejectNextRequesterWake = outcome === "missed";
        emitCompleted(child.runId, child.childSessionKey, child.runId);
        if (outcome === "consumed") {
          await waitForRun(
            child.runId,
            (run) => run.delivery?.requesterDelivery?.state === "consumed",
          );
          continue;
        }
        if (outcome === "quiet") {
          await waitForRun(child.runId, (run) => !run.requesterSettleWake);
        } else {
          await waitForDeliveredCleanup(child.runId);
        }
      }
      await flushOwnedWork();
      if (outcome === "missed") {
        expect(loadExactSessionEntryReadOnly(scope)?.entry).toMatchObject(
          child === first ? { lifecycleRunId: runId } : { status: "done", lastRunId: runId },
        );
      }
      await vi.waitFor(() => {
        expect(delivered).toHaveBeenCalledTimes(child === first ? 0 : 1);
        expect(release).toHaveBeenCalledTimes(child === first ? 0 : 1);
      });
    }
    expect(delivered).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", error: expect.any(String) }),
    );
  });

  it.each(["after", "before"] as const)(
    "wakes a yielded requester with a result that finished %s the yield while its sibling is exec-yielded",
    async (finished) => {
      vi.setSystemTime(100_000);
      await activateRegistry();
      const [done, slow] = ["done", "slow"].map(visibleChild) as [
        ReturnType<typeof visibleChild>,
        ReturnType<typeof visibleChild>,
      ];
      await spawnVisibleChild({ ...slow, requesterTurnRunId: "requester-yield" });
      if (finished === "after") {
        await spawnVisibleChild({ ...done, requesterTurnRunId: "requester-yield" });
      } else {
        await registry.registerSubagentRun(
          createSubagentRunParams({
            ...done,
            label: done.runId,
            sessionEntry: await prepareChildSession(done.childSessionKey, "sess-run-done"),
            requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
            requesterTurnRunId: "requester-yield",
            completionTarget: "parent",
          }),
        );
        const liveTurn = holdLiveRequesterTurns("requester-yield");
        emitCompleted(done.runId, done.childSessionKey, "done findings");
        await flushOwnedWork();
        expect(getAgentCalls()).toHaveLength(0);
        liveTurn.restore();
      }
      await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-yield").execute(
        "yield",
        {},
      );
      await settleTurn("requester-yield", [done, slow], true);
      lifecycleHandler!({
        stream: "lifecycle",
        runId: slow.runId,
        seq: 1,
        ts: Date.now(),
        sessionKey: slow.childSessionKey,
        data: { phase: "end", endedAt: Date.now(), yielded: true },
      });
      if (finished === "after") {
        emitCompleted(done.runId, done.childSessionKey, "done findings");
      }
      await flushOwnedWork();
      expect(registry.getSubagentRunByRunId(slow.runId)).toMatchObject({
        pauseReason: "sessions_yield",
        requesterSettleWake: { status: "pending", rearmGeneration: 1 },
      });
      await vi.waitFor(() => expect(getRequesterWakeCalls()).toHaveLength(1));
      const findings = (request: GatewayRequest | undefined) =>
        String(request?.params?.internalEvents?.[0]?.result ?? request?.params?.message);
      const first = findings(getRequesterWakeCalls()[0]);
      expect(first).toContain("done findings");
      expect(first).toContain("pending delivery: run-slow");
      expect(first).toContain("reply with exactly NO_REPLY");
      await waitForDeliveredCleanup(done.runId);

      const resumeRunId = "run-slow-resume";
      expect(
        await registry.adoptPausedSubagentRunForFollowUp({
          childSessionKey: slow.childSessionKey,
          runId: resumeRunId,
          task: "background command finished",
        }),
      ).toBe(true);
      emitCompleted(resumeRunId, slow.childSessionKey, "slow findings");
      await flushOwnedWork();
      await vi.waitFor(() => expect(getRequesterWakeCalls()).toHaveLength(2));
      const second = findings(getRequesterWakeCalls()[1]);
      expect(second).toContain("slow findings");
      expect(second).not.toContain("done findings");
      await registry.testing.sweepOnceForTests();
      await flushOwnedWork();
      expect(getRequesterWakeCalls()).toHaveLength(2);
    },
  );

  const setStopped = async (abortedLastRun: boolean) => {
    const entry = { ...sessionStore[MAIN_REQUESTER_SESSION_KEY]!, abortedLastRun };
    sessionStore[MAIN_REQUESTER_SESSION_KEY] = entry;
    await replaceSessionEntry(
      { agentId: "main", storePath: sessionStorePath, sessionKey: MAIN_REQUESTER_SESSION_KEY },
      entry,
    );
  };

  it("keeps a stopped chat's yielded result when a sibling without a result to deliver finishes", async () => {
    await activateRegistry();
    const stuck = visibleChild("stuck");
    const sibling = visibleChild("sibling");
    await spawnVisibleChild({ ...stuck, requesterTurnRunId: "requester-failed" });
    await registry.registerSubagentRun(
      createSubagentRunParams({
        ...sibling,
        label: sibling.runId,
        sessionEntry: await prepareChildSession(sibling.childSessionKey, "sess-run-sibling"),
        requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
        expectsCompletionMessage: false,
      }),
    );
    const liveTurn = holdLiveRequesterTurns("requester-failed");
    await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-failed").execute(
      "yield",
      {},
    );
    emitCompleted(stuck.runId, stuck.childSessionKey, "stuck findings");
    await flushOwnedWork();
    liveTurn.restore();
    await setStopped(true);
    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    emitCompleted(sibling.runId, sibling.childSessionKey, "sibling findings");
    await flushOwnedWork();
    await vi.waitFor(() =>
      expect(registry.getSubagentRunByRunId(sibling.runId)?.cleanupCompletedAt).toBeDefined(),
    );
    await flushOwnedWork();
    const stuckWakes = () =>
      getRequesterWakeCalls().filter(({ params }) =>
        JSON.stringify(params).includes("stuck findings"),
      );
    expect(stuckWakes()).toHaveLength(0);
    expect(registry.getSubagentRunByRunId(stuck.runId)).toMatchObject({
      requesterTurnYielded: true,
      delivery: { status: "pending" },
    });

    await setStopped(false);
    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    await waitForDeliveredCleanup(stuck.runId);
    expect(stuckWakes()).toHaveLength(1);
  });

  it("delivers yielded children's results once after their requester turn ended without settling", async () => {
    await activateRegistry();
    const stuck = visibleChild("stuck");
    const twin = visibleChild("twin");
    const busy = visibleChild("busy");
    await spawnVisibleChild({ ...stuck, requesterTurnRunId: "requester-failed" });
    await spawnVisibleChild({ ...twin, requesterTurnRunId: "requester-failed" });
    await spawnVisibleChild({ ...busy, requesterTurnRunId: "requester-later" });
    const liveTurn = holdLiveRequesterTurns("requester-failed");
    await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-failed").execute(
      "yield",
      {},
    );
    emitCompleted(stuck.runId, stuck.childSessionKey, "stuck findings");
    emitCompleted(twin.runId, twin.childSessionKey, "twin findings");
    await flushOwnedWork();
    await spawnVisibleChild({
      ...stuck,
      runId: "run-stuck-followup",
      requesterTurnRunId: "requester-later",
    });

    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    expect(getRequesterWakeCalls()).toHaveLength(0);
    expect(registry.getSubagentRunByRunId(stuck.runId)).toMatchObject({
      requesterTurnYielded: true,
      delivery: { status: "pending" },
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });

    liveTurn.restore();
    const settle = vi.spyOn(requesterYield, "settleRequesterTurnAfterSessionSpawns");
    onTestFinished(() => settle.mockRestore());
    await setStopped(true);
    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    expect(getRequesterWakeCalls()).toHaveLength(0);
    expect(registry.getSubagentRunByRunId(stuck.runId)).toMatchObject({
      requesterTurnYielded: true,
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    await setStopped(false);
    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    await vi.waitFor(() => expect(getRequesterWakeCalls()).toHaveLength(1));
    expect(settle).toHaveBeenCalledOnce();
    await waitForDeliveredCleanup(stuck.runId);
    await waitForDeliveredCleanup(twin.runId);
    expect(registry.getSubagentRunByRunId(twin.runId)?.requesterTurnYielded).toBeUndefined();
    const wake = getRequesterWakeCalls()[0]?.params;
    const findings = String(wake?.internalEvents?.[0]?.result ?? wake?.message);
    expect(findings).toContain("stuck findings");
    expect(findings).toContain("twin findings");
    const settled = registry.getSubagentRunByRunId(stuck.runId);
    expect(settled?.requesterSettleWake).toBeUndefined();
    expect(settled?.requesterTurnYielded).toBeUndefined();

    await registry.testing.sweepOnceForTests();
    await flushOwnedWork();
    expect(getRequesterWakeCalls()).toHaveLength(1);
  });

  it.each(["before", "after"])(
    "delivers a hidden child's result once when it finished %s its yielded requester failed",
    async (finished) => {
      await activateRegistry();
      const child = visibleChild("hidden");
      await registry.registerSubagentRun(
        createSubagentRunParams({
          ...child,
          label: child.runId,
          sessionEntry: await prepareChildSession(child.childSessionKey, "sess-run-hidden"),
          requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
          requesterTurnRunId: "requester-failed",
          completionTarget: "parent",
        }),
      );
      const liveTurn = holdLiveRequesterTurns("requester-failed");
      await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-failed").execute(
        "yield",
        {},
      );
      if (finished === "before") {
        emitCompleted(child.runId, child.childSessionKey, "hidden findings");
        await flushOwnedWork();
        await registry.testing.sweepOnceForTests();
        await flushOwnedWork();
        expect(getAgentCalls()).toHaveLength(0);
        liveTurn.restore();
      } else {
        liveTurn.restore();
        emitCompleted(child.runId, child.childSessionKey, "hidden findings");
        await flushOwnedWork();
        await vi.waitFor(() => expect(getAgentCalls()).toHaveLength(1));
      }
      for (let sweep = 0; sweep < 2; sweep++) {
        await registry.testing.sweepOnceForTests();
        await flushOwnedWork();
        await waitForDeliveredCleanup(child.runId);
        expect(getAgentCalls()).toHaveLength(1);
      }
      const params = getAgentCalls()[0]?.params;
      expect(String(params?.internalEvents?.[0]?.result ?? params?.message)).toContain(
        "hidden findings",
      );
      expect(sendMessageMock).not.toHaveBeenCalled();
    },
  );

  it("retires a delivered wave while a yielded cohort settles during its evaluation", async () => {
    vi.setSystemTime(100_000);
    await activateRegistry();
    const wave = ["wave-a", "wave-b"].map(visibleChild);
    const cohort = visibleChild("cohort");
    for (const child of wave) {
      await spawnVisibleChild({ ...child, requesterTurnRunId: "requester-wave" });
    }
    await settleTurn("requester-wave", wave, false);
    await spawnVisibleChild({ ...cohort, requesterTurnRunId: "requester-cohort" });
    await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-cohort").execute(
      "yield-cohort",
      {},
    );
    await settleTurn("requester-cohort", [cohort], true);
    const alphaPending = createDeferred();
    const releaseAlpha = createDeferred();
    const evaluated = createDeferred<boolean>();
    const release = createDeferred();
    let heldAlpha = false;
    let held = false;
    vi.mocked(maybeWakeRequesterAfterAllChildrenSettled).mockImplementation(async (params) => {
      if (params.settledEntry.runId === wave[0]!.runId && !heldAlpha) {
        heldAlpha = true;
        alphaPending.resolve();
        await releaseAlpha.promise;
      }
      const woke = await wakeRequester(params);
      if (wave.some((child) => child.runId === params.settledEntry.runId) && !held) {
        held = true;
        evaluated.resolve(woke);
        await release.promise;
      }
      return woke;
    });
    try {
      emitCompleted(wave[0]!.runId, wave[0]!.childSessionKey, "wave alpha findings");
      await alphaPending.promise;
      emitCompleted(wave[1]!.runId, wave[1]!.childSessionKey, "wave beta findings");
      await waitForDeliveredCleanup(wave[1]!.runId, { allowPendingRequesterSettleWake: true });
      releaseAlpha.resolve();
      await expect(evaluated.promise).resolves.toBe(false);
      emitCompleted(cohort.runId, cohort.childSessionKey, "cohort findings");
      await vi.waitFor(() => {
        expect(registry.getSubagentRunByRunId(cohort.runId)?.requesterSettleWake).toBeUndefined();
        expect(getRequesterWakeCalls()).toHaveLength(1);
      });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      releaseAlpha.resolve();
      release.resolve();
    }
    await flushOwnedWork();
    expect(
      getRequesterWakeCalls().map((request) => request.params?.inputProvenance?.sourceSessionKey),
    ).toEqual([cohort.childSessionKey]);
    for (const child of wave) {
      expect(registry.getSubagentRunByRunId(child.runId)?.requesterSettleWake).toBeUndefined();
    }
  });

  describe("nested requester yield partition (#207095)", () => {
    it("re-pauses an adopted nested turn so the last partition delivers the final answer", async () => {
      await activateRegistry();

      const nested = visibleChild("nested-b");
      await spawnVisibleChild({ ...nested, requesterTurnRunId: "requester-a-turn" });
      await createRequesterYieldTool(MAIN_REQUESTER_SESSION_KEY, "requester-a-turn").execute(
        "outer-yield",
        {},
      );
      await settleTurn("requester-a-turn", [nested], true);

      const nestedFixture = createRequesterWakeSessionFixture({
        requesterSessionKey: nested.childSessionKey,
        getSessionStore: () => sessionStore,
        getSessionStorePath: () => sessionStorePath,
      });
      const first = visibleChild("c1");
      await nestedFixture.spawnVisibleChild({ ...first, requesterTurnRunId: nested.runId });
      const second = visibleChild("c2");
      await nestedFixture.spawnVisibleChild({ ...second, requesterTurnRunId: nested.runId });
      const yieldNestedTurn = async (runId: string, toolCallId: string) => {
        const tool = createSessionsYieldTool({
          sessionId: `sess-${nested.runId}`,
          claimYield: createRequesterYieldCallback({
            requesterSessionKey: nested.childSessionKey,
            requesterAgentId: "main",
            requesterTurnRunId: runId,
          }),
          onYield: () => {},
        });
        const result = await tool.execute(toolCallId, {});
        expect(result?.details).toMatchObject({ status: "yielded" });
        lifecycleHandler?.({
          stream: "lifecycle",
          runId,
          seq: 1,
          ts: Date.now(),
          sessionKey: nested.childSessionKey,
          data: { phase: "end", startedAt: Date.now(), endedAt: Date.now(), yielded: true },
        });
      };
      await yieldNestedTurn(nested.runId, "nested-first-yield");
      await nestedFixture.settleTurn(nested.runId, [first, second], true);
      await flushAsync();

      emitCompleted(first.runId, first.childSessionKey, "first partition result");
      await flushOwnedWork();
      const partialWake = getRequesterWakeCalls().find((call) =>
        call.params?.idempotencyKey?.includes(`:${nested.childSessionKey}:`),
      );
      expect(partialWake?.params?.message).toContain(`pending delivery: ${second.runId}`);

      const adoptedRunId = "run-nested-b-adopted";
      expect(
        await registry.adoptPausedSubagentRunForFollowUp({
          childSessionKey: nested.childSessionKey,
          runId: adoptedRunId,
          task: "First partition settled; second still running",
        }),
      ).toBe(true);
      await yieldNestedTurn(adoptedRunId, "nested-re-yield");
      await flushOwnedWork();
      expect(subagentRuns.get(adoptedRunId)?.pauseReason).toBe("sessions_yield");
      expect(resolveSubagentYieldWaitSource(subagentRuns.get(adoptedRunId)!)).toBe("waiting");

      emitCompleted(second.runId, second.childSessionKey, "second partition result");
      await flushOwnedWork();
      const finalRunId = "run-nested-b-final";
      expect(
        await registry.adoptPausedSubagentRunForFollowUp({
          childSessionKey: nested.childSessionKey,
          runId: finalRunId,
          task: "Both partitions settled",
        }),
      ).toBe(true);
      emitCompleted(finalRunId, nested.childSessionKey, "final answer");
      await flushOwnedWork();

      expect(subagentRuns.get(finalRunId)?.execution.status).toBe("terminal");
      const outerWakes = getRequesterWakeCalls().filter((call) =>
        call.params?.idempotencyKey?.includes(`:${MAIN_REQUESTER_SESSION_KEY}:`),
      );
      expect(outerWakes).toHaveLength(1);
      expect(outerWakes[0]?.params?.message).toContain("final answer");
    });
  });

  registerRequesterWakeSettlementBoundaryTests({
    ...requesterFixture,
    callGatewayMock,
    flushAsync,
    setReleaseAgentCallGate: (release) => {
      releaseAgentCallGate = release;
    },
    useGlobalSessionScope: () => {
      const cfg = loadConfigMock();
      loadConfigMock.mockReturnValue({ ...cfg, session: { ...cfg.session, scope: "global" } });
    },
  });
});
