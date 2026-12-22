import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createChannelParticipantAdmissionEvidence } from "../../../test/helpers/channel-admission-evidence.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { CompactionAccountingFact } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { EmbeddedAgentQueueHandle } from "../../agents/embedded-agent-runner/runs.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { runWithAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { configureExecutionIdentityAdmissionSink } from "../../audit/execution-identity-admission.js";
import { createChannelAdmissionAudit } from "../../channels/message-access/admission-evidence.js";
import { getDiagnosticSessionActivitySnapshot } from "../../logging/diagnostic-run-activity.js";
import { useBundledProviderPolicyArtifactsForTest } from "../../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import {
  createReplyOperation,
  getSessionControllerOperation,
} from "../../sessions/session-controller.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import { hasReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
  createMockTypingSignaler,
  createFollowupRun,
  createRunResult,
  runFallbackCandidate,
  fallbackAttemptOptions,
  initialFallbackAttemptOptions,
  createMockReplyOperation,
  requireRecord,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";
import type {
  FallbackRunnerParams,
  EmbeddedAgentParams,
} from "./agent-runner-execution.test-support.js";
import { createTypingSignaler } from "./typing-mode.js";
import { createTypingController } from "./typing.js";

useBundledProviderPolicyArtifactsForTest(["openai", "anthropic"]);
const {
  state,
  runTurn: execute,
  runRawTurn,
  terminalEvents,
  clearEvents,
} = await setupExecutionSuite();

function operation(
  name: string,
  overrides: Partial<Parameters<typeof createReplyOperation>[0]> = {},
) {
  const result = createReplyOperation({
    sessionKey: `agent:main:${name}`,
    sessionId: name,
    resetTriggered: false,
    ...overrides,
  });
  onTestFinished(() => result.complete());
  return result;
}

function holdSettledFallback() {
  const candidateSettled = createDeferred();
  const fallbackRelease = createDeferred();
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    const result = await runFallbackCandidate(params, "anthropic", "claude");
    candidateSettled.resolve();
    await fallbackRelease.promise;
    return result;
  });
  return { candidateSettled, fallbackRelease };
}

const compactionTarget = {
  agentId: "main",
  sessionId: "session",
  sessionKey: "agent:main:main",
  storePath: "/tmp/compaction-accounting.sqlite",
  lifecycleRevision: "generation-1",
  activeWriterRunId: "run-compaction",
};

type DurableCompactionFact = Extract<CompactionAccountingFact, { kind: "durable" }>;
function compactionFact(
  count: number,
  tokens: number,
  target: DurableCompactionFact["target"] = compactionTarget,
): DurableCompactionFact {
  return { kind: "durable", count, currentContextSnapshot: { tokens }, target };
}

async function admitEmbeddedRun(params: EmbeddedAgentParams) {
  const admission = (
    params as EmbeddedAgentParams & {
      preparedRunAdmission: { admit: (kind: "embedded") => Promise<unknown> };
    }
  ).preparedRunAdmission;
  await admission.admit("embedded");
  return createRunResult("ok");
}

describe("executeAgentTurn: run lifecycle and ownership", () => {
  it("settles a tool-free response after failed workspace preparation", async () => {
    const ready = createDeferred();
    const waiting = createDeferred();
    const preparationError = new Error("Checkout failed; retry this session.");
    let failure: Error | undefined = undefined;
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult("A response without tools."));
    clearEvents();
    let completed = false;
    const pending = runWithAgentWorkspaceReadiness(
      {
        sessionKey: "main",
        waitUntilReady: () => {
          waiting.resolve();
          return ready.promise;
        },
        assertCurrent: () => {},
        getFailure: () => failure,
      },
      () => runRawTurn(),
    ).finally(() => {
      completed = true;
    });

    await Promise.race([waiting.promise, pending]);
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(completed).toBe(false);
    expect(terminalEvents()).toEqual([]);
    failure = preparationError;
    ready.reject(preparationError);
    await pending;
    expect(terminalEvents()).toHaveLength(1);
    expect(terminalEvents()[0]?.data).toMatchObject({
      phase: "error",
      error: preparationError.message,
    });
  });

  it.each([0, 1])(
    "retains private context facts after direct abort (compactions=%s)",
    async (count) => {
      const onAgentRunTerminalOutcome = vi.fn();
      const fact = compactionFact(count, 40, {
        ...compactionTarget,
        sessionId: "accepted-successor",
      });
      const sessionId = "session";
      const sessionKey = "main";
      const handle: EmbeddedAgentQueueHandle = {
        runId: "restart-after-adoption",
        queueMessage: async () => undefined,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: vi.fn(),
      };
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        setActiveEmbeddedRun(sessionId, handle, sessionKey);
        params.onDeferredLifecycleOwner?.({
          beginRetryWait: () => undefined,
          complete: async () => clearActiveEmbeddedRun(sessionId, handle, sessionKey),
          discard: () => clearActiveEmbeddedRun(sessionId, handle, sessionKey),
        });
        expect(params.onCompactionAccounting).toEqual(expect.any(Function));
        params.onCompactionAccounting?.(fact);
        throw createAgentRunDirectAbortError("rpc");
      });

      try {
        const result = await runRawTurn({ opts: { onAgentRunTerminalOutcome } });

        expect(result.outcome).toEqual({
          kind: "aborted",
          reason: "user",
          sessionWriter: fact.target,
          compaction: { count, durable: [fact] },
        });
        expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("aborted");
        expect(isSessionRunActive(sessionId)).toBe(false);
        const terminals = terminalEvents(result.runId);
        expect(terminals).toHaveLength(1);
        expect(terminals[0]?.data).toMatchObject({
          phase: "error",
          aborted: true,
          stopReason: "aborted",
        });
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, sessionKey);
      }
    },
  );

  it("retains channel evidence across preflight failure, then attributes identity before admission", async () => {
    const order: string[] = [];
    const identityWork: unknown[] = [];
    const decisionReceipts: unknown[] = [];
    const audit = createChannelAdmissionAudit({
      enabled: true,
      decisionSink: (receipt) => {
        order.push("decision");
        decisionReceipts.push(receipt);
        return true;
      },
    });
    const clearIdentitySink = configureExecutionIdentityAdmissionSink((work) => {
      order.push("identity");
      identityWork.push(work);
      return true;
    });
    try {
      const followupRun = createFollowupRun({
        config: { logging: { audit: { executionIdentity: true } } },
      });
      followupRun.channelAdmissionEvidence = createChannelParticipantAdmissionEvidence({
        audit,
        channelId: "whatsapp",
        accountId: "default",
        participantId: "person-42",
      });
      state.resolveCurrentTurnImagesMock.mockRejectedValueOnce(new Error("invalid image metadata"));
      await expect(execute({ followupRun, opts: { runId: "preflight-failure" } })).rejects.toThrow(
        "invalid image metadata",
      );
      expect(identityWork).toEqual([]);
      expect(decisionReceipts).toEqual([]);
      expect(order).toEqual([]);
      state.runEmbeddedAgentMock.mockImplementationOnce(admitEmbeddedRun);
      await execute({ followupRun, opts: { runId: "preflight-success" } });

      expect(order).toEqual(["identity", "decision"]);
      expect(identityWork).toMatchObject([
        {
          kind: "capture",
          envelope: {
            ingress: { kind: "channel", state: "present" },
            invoker: {
              state: "present",
              kind: "person",
              rawPrincipalRef: '["whatsapp","default","person-42"]',
            },
          },
        },
      ]);
      expect(decisionReceipts).toMatchObject([
        {
          action: { family: "channel", operation: "admission" },
          enforcement: { coverageState: "attribution-only" },
        },
      ]);
    } finally {
      clearIdentitySink();
      audit.close();
    }
  });

  it("propagates reply aborts through fallback orchestration and candidates", async () => {
    const controller = new AbortController();
    const { replyOperation } = createMockReplyOperation({ abortSignal: controller.signal });
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult("ok"));

    await execute({ replyOperation });

    const fallbackCall = requireRecord(
      state.runWithModelFallbackMock.mock.calls[0]?.[0],
      "runWithModelFallback params",
    );
    const embeddedCall = requireRecord(
      state.runEmbeddedAgentMock.mock.calls[0]?.[0],
      "runEmbeddedAgent params",
    );
    expect(fallbackCall.sessionId).toBe("session");
    expect(embeddedCall.abortSignal).toBe(fallbackCall.abortSignal);
    expect(embeddedCall.abortSignal).toMatchObject({ aborted: false });

    controller.abort();

    expect(fallbackCall.abortSignal).toMatchObject({ aborted: true });
    expect(embeddedCall.abortSignal).toMatchObject({ aborted: true });
  });

  it("records diagnostic progress from global-lane wait notifications", async () => {
    const replyOperation = operation("global-lane-progress");
    replyOperation.markWaitingForGlobalLane();
    let progressReasonDuringWait: string | undefined;
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onLaneWait?.({ waitMs: 5_000, queuedAhead: 4, waiting: true });
      progressReasonDuringWait = getDiagnosticSessionActivitySnapshot({
        sessionId: replyOperation.sessionId,
        sessionKey: replyOperation.key,
      }).lastProgressReason;
      return createRunResult("ok");
    });

    await execute({ replyOperation });
    expect(progressReasonDuringWait).toBe("global_lane:waiting");
  });

  it.each([
    { source: "model default", override: undefined, expected: "low" },
    { source: "reset to default", override: "default", expected: "low" },
    { source: "inline pin", override: "high", expected: "medium" },
    { source: "session pin", override: undefined, expected: "medium" },
  ] as const)(
    "selects thinking for main-chat fallback with $source",
    async ({ source, override, expected }) => {
      const followupRun = createFollowupRun({
        provider: "openai",
        model: "gpt-5.6-sol",
        thinkLevel: "high",
        thinkingExplicit: true,
        thinkLevelOverride: override,
        thinkingCatalog: [
          { provider: "openai", id: "gpt-5.6-sol", reasoning: true },
          {
            provider: "demo",
            id: "fallback",
            reasoning: true,
            compat: { thinkingLevels: ["off", "low", "medium"], defaultThinkingLevel: "low" },
          },
        ],
        config: {
          agents: {
            defaults: {
              models: {
                "openai/gpt-5.6-sol": {
                  agentRuntime: { id: "openclaw" },
                  params: { thinking: "high" },
                },
                "demo/fallback": { agentRuntime: { id: "openclaw" } },
              },
            },
          },
        },
      });
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          await params.run("openai", "gpt-5.6-sol", initialFallbackAttemptOptions(params));
          return runFallbackCandidate(
            params,
            "demo",
            "fallback",
            fallbackAttemptOptions(params, "unknown"),
          );
        },
      );
      state.runEmbeddedAgentMock.mockResolvedValue(createRunResult("ok"));

      const result = await execute({
        followupRun,
        getActiveSessionEntry: () =>
          source === "session pin"
            ? { sessionId: followupRun.run.sessionId, updatedAt: 0, thinkingLevel: "high" }
            : undefined,
      });

      expect(state.runEmbeddedAgentMock.mock.calls.map((call) => call[0]?.thinkLevel)).toEqual([
        "high",
        expected,
      ]);
      expect(followupRun.run.thinkLevel).toBe("high");
      if (result.kind !== "success") {
        throw new Error("Expected a successful fallback");
      }
      expect(result.runResult.meta.requestShaping?.thinkingClamp).toBe(
        expected === "medium"
          ? "Thinking level clamped to medium for demo/fallback (requested high; preference retained)."
          : undefined,
      );
    },
  );

  it("freezes abort ownership only after model fallback settles", async () => {
    const { replyOperation, freezeAbortMock } = createMockReplyOperation();
    const followupRun = createFollowupRun();
    followupRun.media = [{ path: "/tmp/retry.png", contentType: "image/png" }];
    state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
      expect(freezeAbortMock).not.toHaveBeenCalled();
      await params
        .run("anthropic", "claude", initialFallbackAttemptOptions(params))
        .catch(() => undefined);
      expect(freezeAbortMock).not.toHaveBeenCalled();
      const result = await runFallbackCandidate(
        params,
        "openai",
        "gpt-5.5",
        fallbackAttemptOptions(params, "unknown"),
      );
      expect(freezeAbortMock).not.toHaveBeenCalled();
      return result;
    });
    state.runEmbeddedAgentMock
      .mockRejectedValueOnce(new Error("primary failed"))
      .mockResolvedValueOnce(createRunResult("ok"));

    await execute({ followupRun, replyOperation });

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
    expect(state.runEmbeddedAgentMock.mock.calls.map((call) => call[0]?.media)).toEqual([
      followupRun.media,
      followupRun.media,
    ]);
    expect(freezeAbortMock).toHaveBeenCalledTimes(1);
  });

  it("suppresses a settled fallback result after an accepted user abort", async () => {
    const abortController = new AbortController();
    const { replyOperation, freezeAbortMock } = createMockReplyOperation({
      abortSignal: abortController.signal,
    });
    let operationResult: typeof replyOperation.result = null;
    const { candidateSettled, fallbackRelease } = holdSettledFallback();
    const pendingToolTask = createDeferred();
    const pendingToolTasks = new Set([pendingToolTask.promise]);
    Object.defineProperty(replyOperation, "result", {
      configurable: true,
      get: () => operationResult,
    });
    replyOperation.abortByUser = vi.fn(() => {
      operationResult = { kind: "aborted", code: "aborted_by_user" };
      abortController.abort("user_abort");
      return true;
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult("late reply"));

    const pending = execute({ replyOperation, pendingToolTasks });
    await candidateSettled.promise;
    expect(replyOperation.abortByUser()).toBe(true);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    fallbackRelease.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).toBe(false);
    expect(freezeAbortMock).not.toHaveBeenCalled();
    pendingToolTask.resolve();

    await expect(pending).resolves.toEqual({ kind: "final", payload: {} });
    expect(freezeAbortMock).toHaveBeenCalledTimes(1);
  });

  it("preserves completed compaction without a reply after user abort", async () => {
    const upstreamAbort = new AbortController();
    const replyOperation = operation("upstream-settled-fallback", {
      sessionId: "session",
      upstreamAbortSignal: upstreamAbort.signal,
    });
    replyOperation.setPhase("running");
    const { candidateSettled, fallbackRelease } = holdSettledFallback();
    state.runEmbeddedAgentMock.mockResolvedValueOnce(
      createRunResult("late reply", {
        durationMs: 1,
        contextManagement: { lastTurnCompactions: 1 },
        agentMeta: {
          sessionId: "session",
          provider: "anthropic",
          model: "claude",
          compactionCount: 1,
          compactionTokensAfter: 40,
        },
      }),
    );

    try {
      const params = createMinimalRunAgentTurnParams({ replyOperation });
      params.followupRun.run.sourceReplyDeliveryMode = "message_tool_only";
      const pending = runRawTurn(params);
      await candidateSettled.promise;
      upstreamAbort.abort(new Error("caller cancelled"));
      const expectedAbortResult = {
        kind: "aborted",
        code: "aborted_by_user",
      };
      expect(replyOperation.abortSignal.aborted).toBe(true);
      expect(replyOperation.result).toEqual(expectedAbortResult);
      expect(getSessionControllerOperation(replyOperation.key)).toBe(replyOperation);
      fallbackRelease.resolve();

      expect((await pending).outcome).toEqual({
        kind: "aborted",
        reason: "user",
        compaction: { count: 1, durable: [] },
      });
      expect(replyOperation.result).toEqual(expectedAbortResult);
      expect(getSessionControllerOperation(replyOperation.key)).toBe(replyOperation);
      expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(state.recordMessageToolRunOutcomeMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "mute", runStatus: "aborted" }),
      );
    } finally {
      fallbackRelease.resolve();
      replyOperation.complete();
    }
    expect(getSessionControllerOperation(replyOperation.key)).toBeUndefined();
  });

  it.each([
    { name: "same-owner custody-only", owner: "same", currentContextSnapshot: undefined },
    { name: "unrelated writer", owner: "different", currentContextSnapshot: { tokens: 999 } },
  ] as const)(
    "aggregates fallback counts without borrowing $name context",
    async ({ owner, currentContextSnapshot }) => {
      const first = compactionFact(1, 80);
      const successor = compactionFact(3, 40, { ...compactionTarget, sessionId: "successor" });
      const otherWriter = compactionFact(1, 20, {
        ...compactionTarget,
        sessionId: "successor",
        activeWriterRunId: "other-writer",
      });
      const latest = compactionFact(1, 10, { ...compactionTarget, sessionId: "latest-successor" });
      const modelOnly: CompactionAccountingFact = {
        kind: "durable",
        count: 0,
        ...(currentContextSnapshot ? { currentContextSnapshot } : {}),
        target: {
          ...latest.target,
          activeWriterRunId:
            owner === "different" ? "unrelated-writer" : compactionTarget.activeWriterRunId,
        },
      };
      const facts = [first, undefined, successor, otherWriter, latest, undefined, modelOnly];
      for (const [index, fact] of facts.entries()) {
        state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
          if (fact) {
            expect(params.onCompactionAccounting).toEqual(expect.any(Function));
            params.onCompactionAccounting?.(fact);
          }
          return createRunResult("done", {
            durationMs: 1,
            contextManagement: { lastTurnCompactions: fact ? 99 : index === 1 ? 2 : 0 },
            agentMeta: {
              provider: "anthropic",
              model: "claude",
              compactionCount: fact ? 99 : index === 1 ? 2 : 0,
              lastCallUsage: { input: 777 },
              sessionId: "untrusted-model-id",
            },
          });
        });
      }
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          let result = await params.run(
            "anthropic",
            "primary",
            initialFallbackAttemptOptions(params),
          );
          for (let index = 1; index < facts.length; index += 1) {
            result = await params.run(
              "anthropic",
              `fallback-${index}`,
              fallbackAttemptOptions(params, "unknown"),
            );
          }
          return { result, provider: "anthropic", model: "fallback-6", attempts: [] };
        },
      );

      const result = await runRawTurn();

      expect(result.outcome).toMatchObject({ kind: "settled", autoCompactionCount: 8 });
      expect(result.outcome.compaction).toEqual({
        count: 8,
        durable: [
          { ...otherWriter, currentContextSnapshot: { tokens: undefined } },
          {
            ...latest,
            count: 5,
            currentContextSnapshot: { tokens: undefined },
          },
        ],
      });
    },
  );

  it("signals typing and records the execution boundary before assistant text", async () => {
    const typingSignals = createMockTypingSignaler();
    const onAgentRunStart = vi.fn();
    const replyOperation = operation("execution-boundary");
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      expect(hasReplyOperationExecutionStarted(replyOperation)).toBe(false);
      await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
      params.onExecutionPhase?.({
        phase: "model_call_started",
        provider: "openai",
        model: "gpt-5.4",
      });
      expect(hasReplyOperationExecutionStarted(replyOperation)).toBe(true);
      return createRunResult("final");
    });

    const result = await execute({ opts: { onAgentRunStart }, replyOperation, typingSignals });
    expect(result.kind).toBe("success");
    expect(typingSignals.signalExecutionActivity).toHaveBeenCalledOnce();
    expect(typingSignals.signalRunStart).not.toHaveBeenCalled();
    expect(onAgentRunStart).toHaveBeenCalledOnce();
  });

  it("starts typing in message mode when a harness emits turn_accepted before assistant text", async () => {
    const onReplyStart = vi.fn(async () => {});
    const typing = createTypingController({ onReplyStart, keepalive: false });
    onTestFinished(() => typing.cleanup());
    const typingSignals = createTypingSignaler({ typing, mode: "message" });
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({
        phase: "context_assembled",
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
      });
      await Promise.resolve();
      expect(onReplyStart).not.toHaveBeenCalled();
      params.onExecutionPhase?.({
        phase: "turn_accepted",
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
      });
      await Promise.resolve();
      expect(onReplyStart).toHaveBeenCalledOnce();
      return createRunResult("final");
    });

    const result = await execute({ typingSignals });
    expect(result.kind).toBe("success");
    expect(onReplyStart).toHaveBeenCalledOnce();
  });

  it("registers run ownership before asynchronous image preflight", async () => {
    const agentRunRegistry = await import("../../infra/agent-run-registry.js");
    const registerAgentRunContext = vi.mocked(agentRunRegistry.registerAgentRunContext);
    const imagesStarted = createTestCheckpoint();
    const releaseImages = createDeferred();
    state.resolveCurrentTurnImagesMock.mockImplementationOnce(async () => {
      imagesStarted.resolve();
      await releaseImages.promise;
      return {};
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult("ok"));

    const runPromise = execute();

    try {
      await imagesStarted.waitBefore(runPromise, "image preflight did not start");
      expect(registerAgentRunContext).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          sessionKey: "main",
          sessionId: "session",
        }),
      );
      expect(state.runWithModelFallbackMock).not.toHaveBeenCalled();
    } finally {
      releaseImages.resolve();
      await runPromise;
    }
  });
});
