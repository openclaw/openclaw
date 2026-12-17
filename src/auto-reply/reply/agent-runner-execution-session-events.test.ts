import { assert, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import type { CronAgentExecutionPhaseUpdate } from "../../cron/types.js";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import {
  consumeCronNextCheckProposal,
  createAutomationResultRecorder,
} from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { useBundledProviderPolicyArtifactsForTest } from "../../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  getRawExecuteAgentTurnForTest,
  makeTestSessionStorePath,
  runInitialFallbackAttempt,
  type FallbackRunnerParams,
  setupAgentRunnerExecutionTestState,
  useProductionEmbeddedRunExecutionParamsForTest,
} from "./agent-runner-execution.test-support.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
} from "./session-event-contract.js";
import { createReplyParams } from "./test-helpers.js";

useBundledProviderPolicyArtifactsForTest(["anthropic"]);
const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getRawExecuteAgentTurnForTest();
const { runReplyAgent } = await import("./agent-runner-run.js");

function createScheduledAutomation(): ScheduledSessionAutomation {
  return {
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    admissionSource: "operator-schedule",
    job: {
      id: "scheduled-target-test",
      name: "Scheduled target test",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "session:main",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Check for updates" },
      state: {},
    },
    assertCurrent: vi.fn(),
  };
}

function createEventExecution(): SessionEventExecution {
  return { onStarted: vi.fn(), onTerminal: vi.fn() };
}

function useCliFallback(followupRun: ReturnType<typeof createFollowupRun>) {
  followupRun.run.provider = "claude-cli";
  followupRun.run.model = "claude-opus-4-6";
  state.isCliProviderMock.mockReturnValue(true);
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => ({
    result: await runInitialFallbackAttempt(params, "claude-cli", "claude-opus-4-6"),
    provider: "claude-cli",
    model: "claude-opus-4-6",
    attempts: [],
  }));
}

const completionEvidence = expect.objectContaining({ payloads: [{ text: "done" }] });

describe("ordinary session event execution", () => {
  it.for([
    { runtime: "cli", started: true },
    { runtime: "cli", started: false },
    { runtime: "embedded", started: true },
    { runtime: "embedded", started: false },
  ] as const)(
    "records only execution-started $runtime input on Stop ($started)",
    async ({ runtime, started }, { onTestFinished }) => {
      const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-stop-execution-").make();
      const target = createSqliteTranscriptTarget({ dir, sessionKey: "agent:main:stop-execution" });
      await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
      const recorder = createUserTurnTranscriptRecorder({
        target,
        input: { text: "Remember the screenshot", idempotencyKey: "inbound-message" },
      });
      await useProductionEmbeddedRunExecutionParamsForTest();
      const owned: { operation?: ReplyOperation } = {};
      const followupRun = createFollowupRun({
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        config: { session: { store: target.storePath } },
        skipProviderRuntimeHints: true,
      });
      setRuntimeConfigSnapshot(followupRun.run.config);
      followupRun.userTurnTranscriptRecorder = recorder;
      const execute = vi.fn(async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
        await params.onExecutionStarted?.();
        await recorder.persistApproved();
        assert(params.onExecutionPhase);
        if (runtime === "cli") {
          params.onExecutionPhase({ phase: "process_spawned" });
        }
        if (started) {
          params.onExecutionPhase({ phase: "model_call_started" });
        }
        const operation = owned.operation;
        assert(operation);
        expect(operation.abortByUser()).toBe(true);
        throw operation.abortSignal.reason;
      });
      if (runtime === "cli") {
        useCliFallback(followupRun);
        state.runCliAgentMock.mockImplementationOnce(execute);
      } else {
        state.runEmbeddedAgentMock.mockImplementationOnce(execute);
      }
      const runId = `stop-${runtime}-${started}`;
      expect(recorder.hasPersisted()).toBe(false);
      expect(recorder.getPendingInputMessage?.()).toBeUndefined();
      const result = await runReplyAgent(
        createReplyParams(followupRun, {
          opts: {
            runId,
            userTurnTranscriptRecorder: recorder,
            onReplyOperationOwned: (operation) => {
              owned.operation = operation;
              return false;
            },
          },
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          sessionEntry: { sessionId: target.sessionId, updatedAt: 1 },
          sessionCtx: { Provider: "whatsapp", SenderId: "sender-42", MessageSid: "msg" },
        }),
      );
      expect(execute, JSON.stringify(result)).toHaveBeenCalledOnce();
      assert(owned.operation);
      expect(owned.operation.abortSignal.aborted).toBe(true);
      await owned.operation.ownerSettlement;
      const messages = await readTranscriptMessages(target);
      expect(messages).toHaveLength(1);
      expect(messages[0]?.openclawAbort).toEqual(started ? { aborted: true, runId } : undefined);
    },
  );

  it("saves a confirmed late result before publishing the continuation completion", async ({
    signal,
    onTestFinished,
  }) => {
    const late = await import("../../agents/subagents/registry/subagent-late-exec-completion.js");
    const captured = createDeferred();
    const release = createDeferred();
    const complete = vi.fn(async () => {
      captured.resolve();
      await release.promise;
    });
    const bind = vi.spyOn(late, "bindLateExecCompletion").mockResolvedValue(complete);
    onTestFinished(() => {
      release.resolve();
      bind.mockRestore();
    });
    const event = { ...createEventExecution(), execSourceRunId: "original-producer" };
    const sessionKey = "agent:main:subagent:confirmed-late";
    const followupRun = createFollowupRun({ sessionKey, internalEventExecution: event });
    state.runEmbeddedAgentMock.mockResolvedValue({
      payloads: [{ text: "Confirmed result" }],
      meta: { terminalReply: { disposition: "visible", text: "Confirmed result" } },
    });
    const operation = executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      sessionKey,
      storePath: makeTestSessionStorePath(),
    });
    await withinTest(
      awaitGateBeforeSettlement(captured.promise, operation, "completion was not captured"),
      signal,
    );
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({ sourceRunId: "original-producer" }),
    );
    expect(event.onTerminal).not.toHaveBeenCalled();
    release.resolve();
    await operation;
    expect(event.onTerminal).toHaveBeenCalledOnce();
  });

  it.for(["external_user", "internal_system"] as const)(
    "does not infer an exec continuation from %s provenance",
    async (kind) => {
      const registry = await import("../../infra/agent-run-registry.js");
      const registration = vi.mocked(registry.registerAgentRunContext);
      const followupRun = createFollowupRun({
        inputProvenance: { kind, sourceTool: "exec", runId: "claimed-launch" },
        internalEventExecution: createEventExecution(),
      });
      state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "done" }], meta: {} });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      const context = registration.mock.calls.find(([runId]) => runId === result.runId)?.[1];
      expect(context).toBeDefined();
      expect(context?.execSourceRunId).toBeUndefined();
      expect(state.runEmbeddedAgentMock).toHaveBeenCalled();
    },
  );

  it.for(["embedded", "cli"] as const)(
    "restores exec guidance after queue overflow in the %s turn without changing the system prefix",
    async (runtime, { signal, onTestFinished }) => {
      const registry = await import("../../infra/agent-run-registry.js");
      const registration = vi.mocked(registry.registerAgentRunContext);
      const queue = createQueueCase({ cap: 1 }, 2);
      onTestFinished(() => {
        clearFollowupQueue(queue.key, "reset");
      });
      const completion = createFollowupRun({
        inputProvenance: { kind: "internal_system", sourceTool: "exec", runId: "launch-A" },
        internalEventExecution: { ...createEventExecution(), execSourceRunId: "launch-A" },
        extraSystemPrompt: "Existing shared session instructions",
        extraSystemPromptStatic: "Stable shared session instructions",
      });
      completion.prompt = `Exec completed (job-1234, code 0) :: ${"output ".repeat(40)}`;
      completion.summaryLine = completion.prompt;
      const next = {
        ...completion,
        prompt: "A plugin event",
        summaryLine: "A plugin event",
        run: {
          ...completion.run,
          inputProvenance: { kind: "internal_system" as const, sourceTool: "plugin" },
          internalEventExecution: undefined,
        },
      };
      queue.add(completion);
      queue.add(next);
      const settlements = getExistingFollowupQueue(queue.key)!.entries.map(
        (input) => input.settlement.promise,
      );
      const observed: (RunEmbeddedAgentInternalParams | RunCliAgentParams)[] = [];
      const inspect = async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
        observed.push(params);
        return { payloads: [{ text: "done" }], meta: {} };
      };
      state.runEmbeddedAgentMock.mockImplementation(inspect);
      const staticPrompts: (string | undefined)[] = [];
      state.runCliAgentMock.mockImplementation((params: RunCliAgentParams) => {
        staticPrompts.push(params.extraSystemPromptStatic);
        return inspect(params);
      });
      const failures: unknown[] = [];
      await withinTest(
        queue.drain(async (followupRun) => {
          try {
            if (runtime === "cli") {
              useCliFallback(followupRun);
            }
            const result = await executeAgentTurn({
              ...createMinimalRunAgentTurnParams({ followupRun }),
              commandBody: followupRun.prompt,
            });
            expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
            const context = registration.mock.calls.find(([runId]) => runId === result.runId)?.[1];
            expect(context).toBeDefined();
            expect(context?.execSourceRunId).toBe(
              followupRun.run.inputProvenance?.sourceTool === "exec" ? "launch-A" : undefined,
            );
          } catch (error) {
            failures.push(error);
          } finally {
            await queue.runFollowup(followupRun);
          }
        }),
        signal,
      );
      await Promise.allSettled(settlements);
      expect(failures).toEqual([]);
      expect(observed).toHaveLength(2);
      const prompt = observed[0]!.prompt;
      expect(prompt).toContain(completion.prompt);
      expect(prompt).toContain("[OpenClaw exec completion]");
      expect(prompt).toContain("internal continuation, not a new user request");
      expect(prompt).toContain("requested results not yet delivered");
      expect(prompt).toContain("duplicate or superseded results");
      expect(prompt).toContain("reply NO_REPLY only");
      expect(observed[1]!.prompt).toBe("A plugin event");
      for (const params of observed) {
        expect(params.extraSystemPrompt).toBe("Existing shared session instructions");
      }
      if (runtime === "cli") {
        expect(staticPrompts).toEqual(Array(2).fill("Stable shared session instructions"));
      }
    },
  );

  it.for(["embedded", "cli"] as const)(
    "does not offer NO_REPLY to a subagent exec wake in the %s turn, which must return a result",
    async (runtime) => {
      const followupRun = createFollowupRun({
        sessionKey: "agent:main:subagent:child",
        messageProvider: "webchat",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      });
      if (runtime === "cli") {
        useCliFallback(followupRun);
      }
      const prompts: string[] = [];
      const inspect = async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
        prompts.push(params.prompt);
        return { payloads: [{ text: "done" }], meta: {} };
      };
      state.runEmbeddedAgentMock.mockImplementation(inspect);
      state.runCliAgentMock.mockImplementation(inspect);

      const result = await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun }),
        commandBody: "Exec completed (job-5678, code 0) :: build ok",
      });

      expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("[OpenClaw exec completion]");
      expect(prompts[0]).toContain("requested results not yet delivered");
      expect(prompts[0]).toContain("must end with a visible result");
      expect(prompts[0]).not.toContain("NO_REPLY");
    },
  );

  it.each([
    { steered: false, offersSilence: true },
    { steered: true, offersSilence: false },
  ])(
    "offers NO_REPLY to a main-chat exec wake only when no person is owed a result (steered=$steered)",
    async ({ steered, offersSilence }) => {
      const followupRun = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      });
      const { replyOperation } = createMockReplyOperation();
      if (steered) {
        markReplyOperationUserReplyAccepted(replyOperation, "result-required");
      }
      const prompts: string[] = [];
      state.runEmbeddedAgentMock.mockImplementation(
        async (params: RunEmbeddedAgentInternalParams) => {
          prompts.push(params.prompt);
          return { payloads: [{ text: "done" }], meta: {} };
        },
      );

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun, replyOperation }),
        commandBody: "Exec completed (job-9012, code 0) :: build ok",
      });

      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("[OpenClaw exec completion]");
      if (offersSilence) {
        expect(prompts[0]).toContain("reply NO_REPLY only");
      } else {
        expect(prompts[0]).toContain("must end with a visible result");
        expect(prompts[0]).not.toContain("NO_REPLY");
      }
    },
  );

  it("captures a structured result and binds the scheduled grant to the policy session", async () => {
    const runId = "automation-result-capture";
    const policySessionKey = "agent:main:irc:default:direct:alice";
    const automation = createScheduledAutomation();
    automation.job.payload = {
      kind: "agentTurn",
      message: "Check quietly",
      includeReasoning: true,
    };
    automation.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: vi.fn() };
    const followupRun = createFollowupRun();
    const event = createEventExecution();
    followupRun.run.scheduledAutomation = automation;
    followupRun.run.internalEventExecution = event;
    let recordResult: ReturnType<typeof createAutomationResultRecorder> | undefined;
    let redeemed: unknown[] = [];
    state.runEmbeddedAgentMock.mockImplementationOnce(async (run) => {
      const lookup = { token: run.messageActionTurnCapability, agentId: "main", runId };
      redeemed = [policySessionKey, "agent:main:irc:default:direct:bob", "main"].map((sessionKey) =>
        resolveMessageActionTurnAuthorization({ ...lookup, sessionKey, sessionId: "session" }),
      );
      recordResult = createAutomationResultRecorder(runId, automation.job.id);
      recordResult({ outcome: "no_change", summary: "Nothing new." });
      return { payloads: [{ text: "No updates." }], meta: {} };
    });
    event.onTerminal = vi.fn(() => {
      expect(() => recordResult?.({ outcome: "done", summary: "Too late." })).toThrow(
        "Automation invocation is no longer active",
      );
      consumeCronNextCheckProposal(runId, automation.job.id);
      expect(getAgentRunContext(runId)?.cronRunsByJobId).toBeUndefined();
    });
    const { replyOperation } = createMockReplyOperation();

    const result = await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun, replyOperation, opts: { runId } }),
      runtimePolicySessionKey: policySessionKey,
    });

    expect(event.onTerminal).toHaveBeenCalledOnce();
    expect(result.outcome).toMatchObject({
      kind: "settled",
      status: "ok",
      automation: {
        result: { outcome: "no_change", summary: "Nothing new." },
        includeReasoning: true,
      },
    });
    expect(redeemed[0]).toMatchObject({ sourceReplySessionKey: "main", deliveryAttempt: {} });
    expect(redeemed.slice(1)).toEqual([undefined, undefined]);
  });

  const declared = ["openai/gpt-5.4"];
  it.for([
    { label: "declared fallback", fallbacks: declared, locked: false, expected: declared },
    { label: "explicit empty fallback", fallbacks: [], locked: false, expected: [] },
    { label: "locked session", fallbacks: declared, locked: true, expected: [] },
  ])(
    "preserves scheduled fallback policy: $label",
    async ({ fallbacks, locked, expected }, { onTestFinished }) => {
      const { resolveModelFallbackOptions } = await import("./agent-runner-run-params.js");
      const utils = await import("./agent-runner-utils.js");
      const resolver = vi.mocked(utils.resolveModelFallbackOptions);
      const previousResolver = resolver.getMockImplementation();
      resolver.mockImplementation(resolveModelFallbackOptions);
      onTestFinished(() => {
        if (previousResolver) {
          resolver.mockImplementation(previousResolver);
        }
      });
      const followupRun = createFollowupRun();
      const automation = createScheduledAutomation();
      automation.job.payload = {
        kind: "agentTurn",
        message: "Check for updates",
        model: "anthropic/claude",
        fallbacks,
      };
      followupRun.run.scheduledAutomation = automation;
      followupRun.run.modelSelectionLocked = locked;
      followupRun.run.config.agents = {
        defaults: { model: { primary: "anthropic/claude", fallbacks: ["openai/gpt-4.1"] } },
      };
      state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
      expect(
        state.runEmbeddedAgentEntryMock.mock.calls[0]?.[0].selection.fallbacksOverride,
      ).toEqual(expected);
    },
  );

  it.each(["spawn", "assistant_output_started", "beforePrompt", "before_agent_reply"] as const)(
    "keeps a scheduled notice pending on refusal before CLI launch (%s)",
    async (phase) => {
      const followupRun = createFollowupRun();
      const event = createEventExecution();
      event.onCliLaunch = vi.fn();
      event.onStarted = vi.fn(() => {
        throw new Error("notice ownership changed");
      });
      followupRun.run.internalEventExecution = event;
      followupRun.run.scheduledAutomation = createScheduledAutomation();
      useCliFallback(followupRun);
      state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
        await params.onExecutionStarted?.();
        if (phase === "beforePrompt") {
          await params.beforePrompt?.();
        } else if (phase !== "spawn") {
          params.onExecutionPhase?.({ phase });
        }
        throw new Error("CLI refused");
      });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      expect(event.onTerminal).toHaveBeenCalledWith(result.runId, "failed", expect.anything());
      expect(event.onCliLaunch).not.toHaveBeenCalled();
      const reader = phase === "beforePrompt" || phase === "before_agent_reply";
      expect(event.onStarted).toHaveBeenCalledTimes(reader ? 1 : 0);
    },
  );

  it.for([
    { runtime: "embedded", outcome: "start" },
    { runtime: "embedded", outcome: "retired" },
    { runtime: "cli", outcome: "start" },
    { runtime: "cli", outcome: "retired" },
  ] as const)(
    "keeps $runtime native execution behind final event admission ($outcome)",
    async ({ runtime, outcome }, { signal }) => {
      const entered = createDeferred();
      const release = createDeferred();
      let current = true;
      const event = createEventExecution();
      const observedProgress: string[] = [];
      event.onStarted = vi.fn(() => {
        observedProgress.push("started");
      });
      const onExecutionPhase = vi.fn((info: CronAgentExecutionPhaseUpdate) => {
        observedProgress.push(info.phase);
      });
      const onLaneWait = vi.fn<NonNullable<ScheduledSessionAutomation["onLaneWait"]>>();
      const nativePhase = runtime === "cli" ? "process_spawned" : "model_call_started";
      event.assertCurrent = () => {
        if (!current) {
          throw new Error("event source retired at final admission");
        }
      };
      event.beforeStart = vi.fn(async () => {});
      const scheduledRuns: string[] = [];
      event.beforeScheduledStart = async (runId) => {
        scheduledRuns.push(runId);
        entered.resolve();
        await release.promise;
      };
      const providerWork = vi.fn();
      const followupRun = createFollowupRun();
      followupRun.run.internalEventExecution = event;
      followupRun.run.scheduledAutomation = {
        ...createScheduledAutomation(),
        onExecutionPhase,
        onLaneWait,
        executionIdentity: {
          ingress: { kind: "schedule", boundary: "scheduled-event-test", state: "present" },
        },
      };
      if (runtime === "cli") {
        useCliFallback(followupRun);
        state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
          await params.onExecutionStarted?.();
          providerWork();
          params.onExecutionPhase?.({
            phase: "process_spawned",
            provider: "claude-cli",
            model: "claude-opus-4-6",
          });
          return { payloads: [{ text: "done" }], meta: {} };
        });
      } else {
        state.runEmbeddedAgentMock.mockImplementationOnce(
          async (params: RunEmbeddedAgentInternalParams) => {
            params.onLaneWait?.({ waiting: true, waitMs: 0, queuedAhead: 1 });
            params.onLaneWait?.({ waiting: false, waitMs: 0, queuedAhead: 0 });
            await params.onExecutionStarted?.();
            providerWork();
            params.onExecutionPhase?.({
              phase: "model_call_started",
              provider: "anthropic",
              model: "claude",
            });
            return { payloads: [{ text: "done" }], meta: {} };
          },
        );
      }
      const runId = `scheduled-${runtime}-${outcome}`;
      const lifecycleEvents: AgentEventPayload[] = [];
      const unsubscribe = onAgentEvent((lifecycleEvent) => {
        if (lifecycleEvent.runId === runId && lifecycleEvent.stream === "lifecycle") {
          lifecycleEvents.push(lifecycleEvent);
        }
      });
      const pending = executeAgentTurn(
        createMinimalRunAgentTurnParams({ followupRun, opts: { runId } }),
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, pending, "final event admission"),
          signal,
        );
        expect(providerWork).not.toHaveBeenCalled();
        expect(onLaneWait.mock.calls.map(([info]) => info?.waiting)).toEqual(
          runtime === "embedded" ? [true, false] : [],
        );
        expect(event.onStarted).not.toHaveBeenCalled();
        expect(onExecutionPhase.mock.calls.some(([info]) => info.phase === nativePhase)).toBe(
          false,
        );
        expect(
          lifecycleEvents.some((lifecycleEvent) => lifecycleEvent.data.phase === "start"),
        ).toBe(false);
        current = outcome === "start";
        release.resolve();
        const result = await pending;
        expect(event.beforeStart).toHaveBeenCalledOnce();
        expect(scheduledRuns).toEqual([result.runId]);
        const nativeUpdates = onExecutionPhase.mock.calls
          .map(([info]) => info)
          .filter((info) => info.phase === nativePhase);
        expect(nativeUpdates).toMatchObject(
          outcome === "start" ? [{ jobId: "scheduled-target-test", runId: result.runId }] : [],
        );
        if (outcome === "start") {
          expect(observedProgress.indexOf("started")).toBeLessThan(
            observedProgress.indexOf(nativePhase),
          );
          expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
          expect(providerWork).toHaveBeenCalledOnce();
          expect(event.onStarted).toHaveBeenCalledExactlyOnceWith(result.runId);
          expect(event.onTerminal).toHaveBeenCalledExactlyOnceWith(
            result.runId,
            "completed",
            completionEvidence,
          );
        } else {
          expect(providerWork).not.toHaveBeenCalled();
          expect(event.onStarted).not.toHaveBeenCalled();
          expect(event.onTerminal).toHaveBeenCalledExactlyOnceWith(
            result.runId,
            "failed",
            expect.objectContaining({ payloads: [expect.objectContaining({ isError: true })] }),
          );
          expect(
            lifecycleEvents.some((lifecycleEvent) => lifecycleEvent.data.phase === "start"),
          ).toBe(false);
          expect(
            lifecycleEvents.find((lifecycleEvent) => lifecycleEvent.data.phase === "error")?.data,
          ).toMatchObject({
            executionStarted: false,
            providerStarted: false,
          });
        }
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
        unsubscribe();
      }
    },
  );

  it("waits for source preparation and rejects revoked authority before runtime I/O", async ({
    signal,
  }) => {
    const entered = createDeferred();
    const release = createDeferred();
    let current = true;
    const event = createEventExecution();
    event.assertCurrent = () => {
      if (!current) {
        throw new Error("event source retired");
      }
    };
    event.beforeStart = async () => {
      entered.resolve();
      await release.promise;
    };
    const followupRun = createFollowupRun();
    followupRun.run.internalEventExecution = event;
    const pending = executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    const rejected = expect(pending).rejects.toThrow("event source retired");
    try {
      await withinTest(entered.promise, signal);
      current = false;
      expect(state.resolveCurrentTurnImagesMock).not.toHaveBeenCalled();
      expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(event.onTerminal).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    await rejected;
    expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(event.onStarted).not.toHaveBeenCalled();
    expect(event.onTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "failed",
      undefined,
    );
  });

  it.for(["embedded", "cli"] as const)(
    "records ordinary event start and terminal once through %s",
    async (runtime) => {
      const event = createEventExecution();
      event.beforeStart = vi.fn(async () => {});
      event.beforeScheduledStart = vi.fn(async () => {});
      const followupRun = createFollowupRun();
      followupRun.run.internalEventExecution = event;
      const run = async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
        if (runtime === "embedded") {
          expect(params.trigger).toBe("event");
        } else {
          expect(params.onExecutionStarted).toBeUndefined();
        }
        await params.onExecutionStarted?.();
        params.onExecutionPhase?.({ phase: "model_call_started" });
        params.onExecutionPhase?.({ phase: "assistant_output_started" });
        return { payloads: [{ text: "done" }], meta: {} };
      };
      if (runtime === "cli") {
        useCliFallback(followupRun);
        state.runCliAgentMock.mockImplementationOnce(run);
      } else {
        state.runEmbeddedAgentMock.mockImplementationOnce(run);
      }
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
      expect(event.beforeStart).toHaveBeenCalledOnce();
      expect(event.beforeScheduledStart).not.toHaveBeenCalled();
      expect(event.onStarted).toHaveBeenCalledExactlyOnceWith(result.runId);
      expect(event.onTerminal).toHaveBeenCalledExactlyOnceWith(
        result.runId,
        "completed",
        completionEvidence,
      );
    },
  );

  it("does not record a second terminal when the source terminal callback fails", async () => {
    const event = createEventExecution();
    const terminal = vi.fn(async () => {
      throw new Error("event settlement retired");
    });
    event.onTerminal = terminal;
    const followupRun = createFollowupRun();
    followupRun.run.internalEventExecution = event;
    state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
    await expect(
      executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun })),
    ).rejects.toThrow("event settlement retired");
    expect(terminal).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "completed",
      completionEvidence,
    );
  });
});
