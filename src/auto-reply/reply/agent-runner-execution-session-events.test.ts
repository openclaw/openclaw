import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { buildSourceReplyPayloadState } from "../../agents/embedded-agent-runner/run/source-reply-payloads.js";
import { createEnteredGate, createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import type { CronAgentExecutionPhaseUpdate } from "../../cron/types.js";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import {
  consumeCronNextCheckProposal,
  createAutomationResultRecorder,
} from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  captureExecRequestOwners,
  setExecRequestOwnersUnansweredUserReply,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import { useBundledProviderPolicyArtifactsForTest } from "../../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import { CommandLane } from "../../process/lanes.js";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  getRawExecuteAgentTurnForTest,
  makeTestSessionStorePath,
  runInitialFallbackAttempt,
  type FallbackRunnerParams,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";
import { createReplyTurnLedger } from "./dispatch-from-config.turn-ledger.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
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

function useCliFallback(
  followupRun: ReturnType<typeof createFollowupRun>,
  provider = "claude-cli",
) {
  followupRun.run.provider = provider;
  followupRun.run.model = "claude-opus-4-6";
  state.isCliProviderMock.mockReturnValue(true);
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => ({
    result: await runInitialFallbackAttempt(params, provider, "claude-opus-4-6"),
    provider,
    model: "claude-opus-4-6",
    attempts: [],
  }));
}

const completionEvidence = expect.objectContaining({ payloads: [{ text: "done" }] });

describe("ordinary session event execution", () => {
  it.for([
    ["user turn", "main", () => ({})],
    ["internal event", "main", () => ({ internalEventExecution: createEventExecution() })],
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

  it("tells a queued scheduled turn when its workspace was recreated", async () => {
    const workspace = await import("../../cron/run-workspace.js");
    using prepare = vi.spyOn(workspace, "prepareCronSessionWorktree").mockResolvedValueOnce({
      workspaceDir: "/tmp/recreated-workspace",
      notice: "The workspace was recreated.",
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
    await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        followupRun: createFollowupRun({ scheduledAutomation: createScheduledAutomation() }),
      }),
    );
    expect(prepare).toHaveBeenCalledOnce();
    expect(
      JSON.stringify(state.runEmbeddedAgentMock.mock.lastCall?.[0].currentInboundContext),
    ).toContain("The workspace was recreated.");
  });

  it("saves a confirmed late result before publishing the continuation completion", async ({
    signal,
    onTestFinished,
  }) => {
    const late = await import("../../agents/subagents/registry/subagent-late-exec-completion.js");
    const capturedGate = createEnteredGate();
    const complete = vi.fn(capturedGate.wait);
    const bind = vi.spyOn(late, "bindLateExecCompletion").mockResolvedValue(complete);
    onTestFinished(() => {
      capturedGate.release();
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
    await capturedGate.waitForEntry(operation, "completion was not captured", signal);
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({ sourceRunId: "original-producer" }),
    );
    expect(event.onTerminal).not.toHaveBeenCalled();
    capturedGate.release();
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

  it.each(["unmarked", "withheld"] as const)(
    "keeps the %s private exec wake out of both live chat projections",
    async (privateExecWake) => {
      state.isInternalMessageChannelMock.mockImplementation((channel) => channel === "webchat");
      const followupRun = createFollowupRun({
        sessionKey: "agent:main:dashboard:test",
        messageProvider: "webchat",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
        internalEventExecution: { ...createEventExecution(), deliver: false, privateExecWake },
      });
      useCliFallback(followupRun);
      state.runCliAgentMock.mockResolvedValue({ payloads: [{ text: "private" }], meta: {} });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      const registry = await import("../../infra/agent-run-registry.js");
      expect(vi.mocked(registry.registerAgentRunContext)).toHaveBeenCalledWith(
        result.runId,
        expect.objectContaining({
          isControlUiVisible: false,
          projectSessionMessages: false,
          sessionEventDelivery: false,
        }),
      );
    },
  );

  it("preserves live Control UI visibility for embedded exec wakes", async () => {
    state.isInternalMessageChannelMock.mockImplementation((channel) => channel === "webchat");
    const followupRun = createFollowupRun({
      sessionKey: "agent:main:dashboard:test",
      messageProvider: "webchat",
      inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      internalEventExecution: {
        ...createEventExecution(),
        deliver: false,
        privateExecWake: "unmarked",
      },
    });
    state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "done" }], meta: {} });
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    expect(state.runEmbeddedAgentMock).toHaveBeenCalled();
    const registry = await import("../../infra/agent-run-registry.js");
    const contexts = vi
      .mocked(registry.registerAgentRunContext)
      .mock.calls.filter(([id]) => id === result.runId)
      .map(([, context]) => context);
    expect(contexts.at(-1)?.isControlUiVisible).toBe(true);
    expect(contexts.at(-1)?.projectSessionMessages).not.toBe(false);
  });

  it("requests private guidance for an unmarked CLI exec wake without changing delivery", async () => {
    const followupRun = createFollowupRun({
      sessionKey: "agent:main:main",
      messageProvider: "telegram",
      sourceReplyDeliveryMode: "automatic",
      inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      internalEventExecution: {
        ...createEventExecution(),
        deliver: false,
        privateParentCompletion: true,
        privateExecWake: "unmarked",
      },
    });
    useCliFallback(followupRun);
    state.runCliAgentMock.mockResolvedValue({ payloads: [{ text: "done" }], meta: {} });
    await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    expect(state.runCliAgentMock.mock.calls[0]?.[0]).toMatchObject({
      privateExecWake: "unmarked",
      sourceReplyDeliveryMode: "automatic",
    });
  });

  it.for(["embedded", "cli"] as const)(
    "requests a final update without lifting privacy for the next command on a marked %s exec wake",
    async (runtime) => {
      const followupRun = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
        internalEventExecution: {
          ...createEventExecution(),
          deliver: false,
          privateParentCompletion: true,
          replyOnExit: true,
        },
      });
      if (runtime === "cli") {
        useCliFallback(followupRun);
      }
      const runner = runtime === "cli" ? state.runCliAgentMock : state.runEmbeddedAgentMock;
      runner.mockResolvedValue({ payloads: [{ text: "done" }], meta: {} });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      const registry = await import("../../infra/agent-run-registry.js");
      expect(vi.mocked(registry.registerAgentRunContext)).toHaveBeenCalledWith(
        result.runId,
        expect.objectContaining({ sessionEventDelivery: false, privateParentCompletion: true }),
      );
      const turn = runner.mock.calls[0]?.[0];
      expect(Reflect.get(turn!, "privateExecWake")).toBeUndefined();
      expect(turn?.prompt).toContain("The user is waiting for this command");
      expect(turn?.prompt).not.toContain("message(action=send");
      expect(turn?.prompt).not.toContain("reply NO_REPLY only");
      expect(turn?.prompt).not.toContain("Stay silent for routine output");
      expect(turn?.prompt).toContain("must end with a visible result");
      expect(turn?.terminalReplyExpectation).toBe("result-required");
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
      expect(prompt).not.toContain("The user is waiting for this command");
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

  it.for(["embedded", "cli"] as const)(
    "requires a visible reply on %s exec wakes after a silent user turn until delivery settles",
    async (runtime) => {
      let capturedOwners: readonly ExecRequestOwner[] | undefined;
      const userTurn = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "external_user" },
      });
      state.runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          capturedOwners = captureExecRequestOwners({
            runId: params.runId,
            sessionId: params.sessionId,
          });
          return { payloads: [], meta: { terminalReply: { disposition: "silent" } } };
        },
      );

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun: userTurn }),
        commandBody: "Run the long build",
      });
      expect(capturedOwners?.length).toBeGreaterThan(0);

      const seen: Array<{ prompt: string; terminalReplyExpectation?: string }> = [];
      const runExecWake = async (
        reply: "silent" | "generated-undelivered" | "delivered",
        jobId: string,
      ) => {
        const wake = createFollowupRun({
          sessionKey: "agent:main:main",
          messageProvider: "telegram",
          inputProvenance: { kind: "internal_system", sourceTool: "exec" },
          internalEventExecution: {
            ...createEventExecution(),
            execRequestOwners: capturedOwners,
          },
        });
        if (runtime === "cli") {
          useCliFallback(wake);
        }
        const inspect = async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
          seen.push({
            prompt: params.prompt,
            terminalReplyExpectation: params.terminalReplyExpectation,
          });
          if (reply === "silent") {
            return { payloads: [], meta: { terminalReply: { disposition: "silent" as const } } };
          }
          return {
            payloads: [{ text: "Build finished." }],
            ...(reply === "delivered" ? { sourceReplyDeliveryState: "delivered" as const } : {}),
            meta: {
              terminalReply: { disposition: "visible" as const, text: "Build finished." },
            },
          };
        };
        state.runEmbeddedAgentMock.mockImplementationOnce(inspect);
        state.runCliAgentMock.mockImplementationOnce(inspect);
        await executeAgentTurn({
          ...createMinimalRunAgentTurnParams({ followupRun: wake }),
          commandBody: `Exec completed (${jobId}, code 0) :: ok`,
        });
      };

      await runExecWake("silent", "job-1");
      await runExecWake("generated-undelivered", "job-2");
      await runExecWake("delivered", "job-3");
      await runExecWake("silent", "job-4");

      expect(seen).toHaveLength(4);
      expect(seen[0]?.terminalReplyExpectation).toBe("result-required");
      expect(seen[0]?.prompt).not.toContain("NO_REPLY");
      expect(seen[0]?.prompt).toContain("has not received a visible reply");
      expect(seen[1]?.terminalReplyExpectation).toBe("result-required");
      expect(seen[1]?.prompt).not.toContain("NO_REPLY");
      expect(seen[2]?.terminalReplyExpectation).toBe("result-required");
      expect(seen[2]?.prompt).not.toContain("NO_REPLY");
      expect(seen[3]?.terminalReplyExpectation).not.toBe("result-required");
      expect(seen[3]?.prompt).toContain("reply NO_REPLY only");
    },
  );

  it.each([
    { delivery: "suppressed" as const, expectsRequired: true },
    { delivery: "failed" as const, expectsRequired: true },
    { delivery: "progress" as const, expectsRequired: true },
    { delivery: "waiting" as const, expectsRequired: true },
    { delivery: "delivered" as const, expectsRequired: false },
  ])(
    "clears unanswered user turn state only after settled final delivery ($delivery)",
    async ({ delivery, expectsRequired }) => {
      const captured = new Set<ExecRequestOwner>();
      const dispatcher = createReplyDispatcher({
        deliver: async () => {
          if (delivery === "failed") {
            throw new Error("transport failed");
          }
        },
        onError: () => {},
      });
      const ledger = createReplyTurnLedger(dispatcher, {
        onTerminalDelivered: () => setExecRequestOwnersUnansweredUserReply([...captured], false),
      });
      const userTurn = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "external_user" },
      });
      const progress =
        delivery === "progress"
          ? [{ text: "Started the build.", sourceReplyFinal: false }]
          : undefined;
      const payloads = progress
        ? buildSourceReplyPayloadState({ payloads: progress, sessionKey: "agent:main:main" })
            .replyItems
        : [{ text: "Started the build." }];
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads,
        messagingToolSourceReplyPayloads: progress,
        meta: {
          terminalReply: { disposition: "visible" as const, text: "Started the build." },
        },
      });

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({
          followupRun: userTurn,
          opts: {
            onExecRequestOwnersCaptured: (owners) => {
              for (const owner of owners) {
                captured.add(owner);
              }
            },
          },
        }),
        commandBody: "Run the build",
      });
      expect(captured.size).toBeGreaterThan(0);

      if (delivery === "suppressed") {
        ledger.recordRoutedDelivery(
          "final",
          { text: "Started the build." },
          { ok: true, delivered: false, reason: "cancelled_by_reply_payload_sending_hook" },
        );
      } else {
        for (const payload of payloads) {
          ledger.sendQueued(
            "final",
            delivery === "waiting"
              ? setReplyPayloadMetadata(payload, { continuationStatus: true })
              : payload,
          );
        }
        dispatcher.markComplete();
        await ledger.settleQueued();
        if (delivery === "progress") {
          expect(ledger.hasObservedDelivery()).toBe(true);
        }
      }

      let wakePrompt = "";
      let wakeExpectation: string | undefined;
      const wake = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
        internalEventExecution: {
          ...createEventExecution(),
          execRequestOwners: [...captured],
        },
      });
      state.runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          wakePrompt = params.prompt;
          wakeExpectation = params.terminalReplyExpectation;
          return { payloads: [], meta: { terminalReply: { disposition: "silent" as const } } };
        },
      );

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun: wake }),
        commandBody: "Exec completed (job-settlement, code 0) :: ok",
      });

      if (expectsRequired) {
        expect(wakeExpectation).toBe("result-required");
        expect(wakePrompt).not.toContain("NO_REPLY");
      } else {
        expect(wakeExpectation).not.toBe("result-required");
        expect(wakePrompt).toContain("reply NO_REPLY only");
      }
    },
  );

  it.each(["settled-visible-user", "silent-scheduled"] as const)(
    "keeps exec wakes optional after %s turns",
    async (mode) => {
      let capturedOwners: readonly ExecRequestOwner[] | undefined;
      const initialTurn = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance:
          mode === "settled-visible-user"
            ? { kind: "external_user" }
            : { kind: "internal_system", sourceTool: "cron" },
        ...(mode === "silent-scheduled"
          ? {
              scheduledAutomation: createScheduledAutomation(),
              internalEventExecution: createEventExecution(),
            }
          : {}),
      });
      state.runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          capturedOwners = captureExecRequestOwners({
            runId: params.runId,
            sessionId: params.sessionId,
          });
          return mode === "settled-visible-user"
            ? {
                payloads: [{ text: "Started the build." }],
                sourceReplyDeliveryState: "delivered" as const,
                meta: {
                  terminalReply: { disposition: "visible" as const, text: "Started the build." },
                },
              }
            : { payloads: [], meta: { terminalReply: { disposition: "silent" as const } } };
        },
      );

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun: initialTurn }),
        commandBody: "Run the build",
      });
      expect(capturedOwners?.length).toBeGreaterThan(0);

      let wakePrompt = "";
      let wakeExpectation: string | undefined;
      const wake = createFollowupRun({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
        internalEventExecution: {
          ...createEventExecution(),
          execRequestOwners: capturedOwners,
        },
      });
      state.runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          wakePrompt = params.prompt;
          wakeExpectation = params.terminalReplyExpectation;
          return { payloads: [], meta: { terminalReply: { disposition: "silent" as const } } };
        },
      );

      await executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun: wake }),
        commandBody: "Exec completed (job-keep-optional, code 0) :: ok",
      });

      expect(wakeExpectation).not.toBe("result-required");
      expect(wakePrompt).toContain("reply NO_REPLY only");
    },
  );

  it("propagates progressCardVisibleInChat=false for Telegram streaming.mode off, external exec wakes, and CLI WhatsApp turns", async () => {
    const seenVisibility: Array<boolean | undefined> = [];
    const inspect = async (params: RunEmbeddedAgentInternalParams | RunCliAgentParams) => {
      seenVisibility.push(params.progressCardVisibleInChat);
      return { payloads: [{ text: "ok" }], meta: {} };
    };
    state.runEmbeddedAgentMock.mockImplementation(inspect);
    state.runCliAgentMock.mockImplementation(inspect);

    const quietTelegramTurn = createFollowupRun({
      sessionKey: "agent:main:main",
      messageProvider: "telegram",
      config: { channels: { telegram: { streaming: { mode: "off" } } } },
    });
    await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun: quietTelegramTurn }),
      commandBody: "Check build",
    });

    const telegramExecWake = createFollowupRun({
      sessionKey: "agent:main:main",
      messageProvider: "telegram",
      config: { channels: { telegram: { streaming: { mode: "progress" } } } },
      inputProvenance: { kind: "internal_system", sourceTool: "exec" },
    });
    await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun: telegramExecWake }),
      commandBody: "Exec completed (job-vis, code 0) :: ok",
    });

    const whatsappCliTurn = createFollowupRun({
      sessionKey: "agent:main:main",
      messageProvider: "whatsapp",
    });
    useCliFallback(whatsappCliTurn);
    await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({
        followupRun: whatsappCliTurn,
        opts: { progressCardVisibleInChat: false },
      }),
      commandBody: "Check build",
    });

    expect(seenVisibility).toEqual([false, false, false]);
  });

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

  it("limits an event automation to its owner's tools without granting scheduled messaging", async () => {
    const runId = "limited-event";
    const ownerSender = { messageProvider: "webchat", senderId: "bob" };
    const automation = createScheduledAutomation();
    automation.job.payload = { kind: "systemEvent", text: "Check the queue" };
    automation.occurrence = { ...TEST_SCHEDULED_OCCURRENCE, ownerSender: () => ownerSender };
    automation.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: vi.fn() };
    const { resolveReplyScheduledToolPolicy } = await import("./agent-runner-run-params.js");
    expect(resolveReplyScheduledToolPolicy({ scheduledAutomation: automation })).toEqual({
      version: 1,
      mode: "trusted",
      ownerSender,
    });
    expect(
      resolveReplyScheduledToolPolicy({ scheduledAutomation: automation, config: {} }),
    ).toBeUndefined();
    expect(
      resolveReplyScheduledToolPolicy({
        scheduledAutomation: automation,
        config: {
          agents: {
            entries: { work: { tools: { toolsBySender: { "id:bob": { deny: ["exec"] } } } } },
          },
        },
        agentId: "work",
      }),
    ).toMatchObject({ ownerSender });
    expect(
      resolveReplyScheduledToolPolicy({
        scheduledAutomation: automation,
        config: {
          channels: {
            telegram: { groups: { dev: { toolsBySender: { "id:bob": { deny: ["exec"] } } } } },
          },
        },
      }),
    ).toMatchObject({ ownerSender });
    const followupRun = createFollowupRun();
    followupRun.run.scheduledAutomation = automation;
    let authorization: ReturnType<typeof resolveMessageActionTurnAuthorization>;
    state.runEmbeddedAgentMock.mockImplementationOnce(async (run) => {
      authorization = resolveMessageActionTurnAuthorization({
        token: run.messageActionTurnCapability,
        agentId: "main",
        runId,
        sessionKey: "main",
        sessionId: "session",
      });
      return { payloads: [{ text: "done" }], meta: {} };
    });
    await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun, opts: { runId } }));
    expect(authorization).toMatchObject({ deliveryAttempt: {} });
    expect(authorization?.scheduled).toBeUndefined();
  });

  const declared = ["openai/gpt-5.4"];
  it.each([
    { label: "chat", sessionKey: "agent:main:main", expected: declared },
    { label: "empty list", sessionKey: "agent:main:main", empty: true, expected: [] },
    { label: "locked", sessionKey: "agent:main:main", locked: true, expected: [] },
    { label: "visible child", sessionKey: "agent:main:task:child", spawned: true, expected: [] },
    { label: "legacy hidden child", sessionKey: "agent:main:subagent:child", expected: [] },
    { label: "exec stall", sessionKey: "agent:main:main", stall: true, expected: [] },
    { label: "MCP completion", sessionKey: "agent:main:main", mcp: true, expected: [] },
    { label: "scheduled completion", sessionKey: "agent:main:main", scheduled: true, expected: [] },
    { label: "other event", sessionKey: "agent:main:main", otherEvent: true, expected: [] },
  ])("keeps the selected model policy on completion: $label", async (testCase) => {
    const { resolveModelFallbackOptions } = await import("./agent-runner-run-params.js");
    const followupRun = createFollowupRun({
      sessionKey: testCase.sessionKey,
      provider: "selected",
      model: "model",
      hasSessionModelOverride: true,
      modelOverrideSource: "user",
      modelSelectionLocked: "locked" in testCase,
      subagentSpawnLineage: "spawned" in testCase,
      inputProvenance: {
        kind: "internal_system",
        sourceTool: "otherEvent" in testCase ? "plugin" : "exec",
        mcpTask: "mcp" in testCase ? true : undefined,
      },
      internalEventExecution: {
        ...createEventExecution(),
        execCompletion: "stall" in testCase || "otherEvent" in testCase ? undefined : true,
        scheduledOrigin: "scheduled" in testCase ? true : undefined,
      },
      config: {
        agents: {
          defaults: {
            model: { primary: "primary/model", fallbacks: "empty" in testCase ? [] : declared },
          },
        },
      },
    });
    expect(resolveModelFallbackOptions(followupRun.run).fallbacksOverride).toEqual(
      testCase.expected,
    );
  });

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

  it.each(
    ["claude-cli", "fixture-sdk"].flatMap((provider) =>
      [false, true].flatMap((scheduled) =>
        [false, true].map((reader) => ({ provider, scheduled, reader })),
      ),
    ),
  )(
    "records session event prompt exposure before a slot refusal ($provider, scheduled: $scheduled, reader: $reader)",
    async ({ provider, scheduled, reader }) => {
      const followupRun = createFollowupRun();
      const event = createEventExecution();
      event.onCliLaunch = vi.fn();
      followupRun.run.internalEventExecution = event;
      if (scheduled) {
        followupRun.run.scheduledAutomation = createScheduledAutomation();
      }
      useCliFallback(followupRun, provider);
      const read = vi.fn();
      const terminal = vi.fn<NonNullable<SessionEventExecution["onTerminalEvent"]>>();
      event.onTerminalEvent = terminal;
      const handoffAt = Date.now() + 2_000;
      state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
        await params.onExecutionStarted?.();
        if (reader) {
          using _ = vi.spyOn(Date, "now").mockReturnValue(handoffAt);
          await params.beforePrompt?.();
          read();
        }
        throw Object.assign(new Error("No CLI slot opened"), { code: "cli_live_session_limit" });
      });
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
      expect(state.runCliAgentMock).toHaveBeenCalledWith(expect.objectContaining({ provider }));
      expect(event.onTerminal).toHaveBeenCalledWith(result.runId, "failed", expect.anything());
      expect(event.onCliLaunch).not.toHaveBeenCalled();
      expect(terminal).toHaveBeenCalledOnce();
      const data = terminal.mock.calls[0]?.[0].data;
      if (reader) {
        expect(data?.startedAt).toBe(handoffAt);
        expect(event.onStarted).toHaveBeenCalledExactlyOnceWith(result.runId);
        expect(event.onStarted).toHaveBeenCalledBefore(read);
      } else {
        expect(data).not.toHaveProperty("startedAt");
        expect(event.onStarted).not.toHaveBeenCalled();
      }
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
      const entered = createTestCheckpoint();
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
        await entered.waitBefore(pending, "final event admission", signal);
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
    const enteredGate = createEnteredGate();
    let current = true;
    const event = createEventExecution();
    event.assertCurrent = () => {
      if (!current) {
        throw new Error("event source retired");
      }
    };
    event.beforeStart = enteredGate.wait;
    const followupRun = createFollowupRun();
    followupRun.run.internalEventExecution = event;
    const pending = executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    const rejected = expect(pending).rejects.toThrow("event source retired");
    try {
      await withinTest(enteredGate.entered, signal);
      current = false;
      expect(state.resolveCurrentTurnImagesMock).not.toHaveBeenCalled();
      expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(event.onTerminal).not.toHaveBeenCalled();
    } finally {
      enteredGate.release();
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
