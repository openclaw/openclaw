import { describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import * as cronInference from "../../cron/run-inference.js";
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
import { CommandLane } from "../../process/lanes.js";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  getRawExecuteAgentTurnForTest,
  runInitialFallbackAttempt,
  type FallbackRunnerParams,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
} from "./session-event-contract.js";

useBundledProviderPolicyArtifactsForTest(["anthropic"]);
const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getRawExecuteAgentTurnForTest();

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

function handoff(handoffLane: SessionEventExecution["handoffLane"]) {
  return {
    inputProvenance: { kind: "internal_system" as const, sourceTool: "tool_handoff" },
    internalEventExecution: { ...createEventExecution(), handoffLane },
  };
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
    ["user turn", "main", () => ({})],
    ["internal event", "cron-nested", () => ({ internalEventExecution: createEventExecution() })],
    ["interactive handoff", "main", () => handoff(CommandLane.Main)],
    ["scheduled handoff", "cron-nested", () => handoff(CommandLane.CronNested)],
    ["restart handoff", "restart-recovery", () => handoff(CommandLane.RestartRecovery)],
    [
      "restart event",
      "restart-recovery",
      () => ({
        inputProvenance: { kind: "internal_system" as const, sourceTool: "restart" },
        internalEventExecution: createEventExecution(),
      }),
    ],
    [
      "scheduled event",
      "cron-nested",
      () => ({
        scheduledAutomation: createScheduledAutomation(),
        internalEventExecution: createEventExecution(),
      }),
    ],
  ] as const)("admits a %s through the %s lane", async ([, lane, overrides]) => {
    state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
    await executeAgentTurn(
      createMinimalRunAgentTurnParams({ followupRun: createFollowupRun(overrides()) }),
    );
    expect(state.runEmbeddedAgentMock).toHaveBeenLastCalledWith(expect.objectContaining({ lane }));
  });

  it.for(["embedded", "cli"] as const)(
    "restores exec guidance after queue overflow in the %s turn without changing the system prefix",
    async (runtime, { signal, onTestFinished }) => {
      const queue = createQueueCase({ cap: 1 }, 2);
      onTestFinished(() => {
        clearFollowupQueue(queue.key);
      });
      const completion = createFollowupRun({
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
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
      expect(prompt).toContain("[Queue overflow]");
      expect(prompt).not.toContain(completion.prompt);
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
        // A person's message already joined this operation and is owed an answer.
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
      // Tools redeem under this peer's policy key only; the grant names its executing session.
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

  it.each([
    { runtime: "embedded", revoke: false },
    { runtime: "cli", revoke: false },
    { runtime: "cli", revoke: true },
  ] as const)(
    "keeps scheduled credential authority through $runtime execution (revoked=$revoke)",
    async ({ runtime, revoke }) => {
      const automation = createScheduledAutomation();
      const authRequirement = runtime === "cli" ? ("subscription" as const) : ("api-key" as const);
      automation.job.inferenceBinding = {
        version: 1,
        provider: runtime === "cli" ? "claude-cli" : "anthropic",
        profileId: "scheduled-profile",
        authorizationId: "a".repeat(64),
        authRequirement,
        source: "auto",
      };
      const followupRun = createFollowupRun({
        scheduledAutomation: automation,
        authProfileId: "destination-profile",
        authProfileIdSource: "user",
      });
      let retired = false;
      const assertCurrent = vi.fn(() => {
        if (retired) {
          throw new Error("scheduled credential retired");
        }
      });
      const dispose = vi.fn();
      const assertCandidate = vi.fn();
      const onSuccessfulAuthProfile = vi.fn();
      const authProfileBinding = {
        profileId: "scheduled-profile",
        authRequirement,
        assertCurrent,
        revalidate: async () => {},
      };
      using acquire = vi.spyOn(cronInference, "prepareCronRunInference");
      acquire.mockResolvedValue({
        runParams: () => ({
          authProfileId: "scheduled-profile",
          authProfileIdSource: "auto",
          authProfileBinding,
          allowAuthProfileFallback: false,
          onSuccessfulAuthProfile,
        }),
        runtimeSessionEntry: (entry) => entry,
        assertCandidate,
        assertCurrent: () => assertCurrent(),
        resolveCliAuthProfile: vi.fn(async () => "scheduled-profile"),
        dispose,
      });
      const settle = vi.fn(async () => {
        expect(dispose).not.toHaveBeenCalled();
      });
      if (runtime === "cli") {
        useCliFallback(followupRun);
        state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
          expect(params.authProfileId).toBe("scheduled-profile");
          expect(params.assertCurrent).toBeTypeOf("function");
          params.assertCurrent?.();
          retired = revoke;
          // The CLI owner rechecks after awaited preparation.
          params.assertCurrent?.();
          return { payloads: [{ text: "done" }], meta: {} };
        });
      } else {
        state.runEmbeddedAgentMock.mockImplementationOnce(
          async (params: RunEmbeddedAgentInternalParams) => {
            expect(params.authProfileId).toBe("scheduled-profile");
            expect(params.authProfileIdSource).toBe("auto");
            expect(params.authProfileBinding).toBe(authProfileBinding);
            expect(params.allowAuthProfileFallback).toBe(false);
            params.onSuccessfulAuthProfile?.("scheduled-profile");
            params.onDeferredLifecycleOwner?.({
              complete: settle,
              discard: vi.fn(),
              beginRetryWait: vi.fn(),
            });
            expect(dispose).not.toHaveBeenCalled();
            return { payloads: [{ text: "done" }], meta: {} };
          },
        );
      }
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome).toMatchObject(
        revoke ? { kind: "rejected" } : { kind: "settled", status: "ok" },
      );
      if (runtime === "cli") {
        expect(assertCurrent).toHaveBeenCalledTimes(2);
      } else {
        expect(assertCandidate).toHaveBeenCalledWith("anthropic", false);
        expect(onSuccessfulAuthProfile).toHaveBeenCalledExactlyOnceWith("scheduled-profile");
        expect(settle).toHaveBeenCalledOnce();
      }
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("lets a cross-provider CLI fallback select its own account, not the recorded one", async () => {
    const automation = createScheduledAutomation();
    automation.job.inferenceBinding = {
      version: 1,
      provider: "openai",
      profileId: "openai:primary",
      authorizationId: "a".repeat(64),
      authRequirement: "api-key",
      source: "user",
    };
    // Admission selects the recorded account for the run; the CLI fallback is on another provider.
    const followupRun = createFollowupRun({
      scheduledAutomation: automation,
      authProfileId: "openai:primary",
      authProfileIdSource: "user",
    });
    useCliFallback(followupRun);
    using acquire = vi.spyOn(cronInference, "prepareCronRunInference");
    acquire.mockResolvedValue({
      runParams: () => ({
        scheduledLiveProviderAuth: true,
        authProfileId: undefined,
        authProfileIdSource: undefined,
      }),
      runtimeSessionEntry: (entry) => entry,
      assertCandidate: vi.fn(),
      assertCurrent: vi.fn(),
      resolveCliAuthProfile: async (provider, _recorded, live) => {
        expect(provider).toBe("claude-cli");
        return await live();
      },
      dispose: vi.fn(),
    });
    state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      // The recorded openai account never reaches the Claude CLI selection.
      expect(params.authProfileId).not.toBe("openai:primary");
      return { payloads: [{ text: "done" }], meta: {} };
    });

    const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({
      kind: "settled",
      status: "ok",
    });
    expect(state.runCliAgentMock).toHaveBeenCalledOnce();
  });

  it("resolves a session job's candidates on its captured runtime, not the row's override", async () => {
    const automation = createScheduledAutomation();
    automation.job.inferenceBinding = {
      version: 1,
      provider: "anthropic",
      profileId: "scheduled-profile",
      authorizationId: "a".repeat(64),
      authRequirement: "api-key",
      source: "auto",
      runtime: "openclaw",
    };
    const followupRun = createFollowupRun({ scheduledAutomation: automation });
    const rowEntry = { sessionId: "row", updatedAt: 1, agentRuntimeOverride: "claude-cli" };
    const runtimeSessionEntry = vi.fn(() => ({ agentRuntimeOverride: "openclaw" }));
    const assertCandidate = vi.fn();
    using acquire = vi.spyOn(cronInference, "prepareCronRunInference");
    acquire.mockResolvedValue({
      runParams: () => ({
        authProfileId: "scheduled-profile",
        authProfileIdSource: "auto",
        allowAuthProfileFallback: false,
      }),
      runtimeSessionEntry,
      assertCandidate,
      assertCurrent: vi.fn(),
      resolveCliAuthProfile: vi.fn(async () => "scheduled-profile"),
      dispose: vi.fn(),
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });

    const result = await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      getActiveSessionEntry: () => rowEntry,
    });

    expect(result.outcome).toMatchObject({ kind: "settled", status: "ok" });
    expect(runtimeSessionEntry).toHaveBeenCalledWith(rowEntry, "anthropic");
    expect(assertCandidate).toHaveBeenCalledWith("anthropic", false, "openclaw");
    expect(state.runCliAgentMock).not.toHaveBeenCalled();
  });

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
