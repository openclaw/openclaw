import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  mockedGlobalHookRunner,
  mockedClassifyAssistantFailoverReason,
  mockedRunEmbeddedAttempt,
  mockedBuildEmbeddedRunPayloads,
  createOverflowRunParams,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createFreshRunIntegrationState,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

let state: OpenClawTestState;
let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;

describe("sessions_yield orchestration", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    state = await createFreshRunIntegrationState("sessions-yield.orchestration");
    mockedGlobalHookRunner.hasHooks.mockImplementation(() => false);
  });

  afterEach(async () => {
    await state?.cleanup();
  });

  it.each([
    { spawnOnRetry: false, agentHarnessId: "openclaw", outerCandidate: false },
    { spawnOnRetry: true, agentHarnessId: "codex", outerCandidate: false },
    { spawnOnRetry: true, agentHarnessId: "openclaw", outerCandidate: true },
  ])(
    "preserves child ownership through transient retries ($agentHarnessId, new child: $spawnOnRetry, candidate: $outerCandidate)",
    async ({ spawnOnRetry, agentHarnessId, outerCandidate }) => {
      const registry = await import("../subagents/registry/subagent-registry.js");
      const { settleRequesterTurnAfterSessionSpawns } =
        await import("../subagents/registry/subagent-registry-requester-yield.js");
      const { createReplyOperation } = await import("../../sessions/session-controller.js");
      const params = { ...createOverflowRunParams(state), runId: "yield-retry-parent" };
      const runs = new Map<string, SubagentRunRecord>();
      const persistOrThrow = vi.fn();
      const schedule = vi.fn();
      const { createRequesterInitialTransferFixture, markRequesterTurnYieldedWithAuthority } =
        await import("../subagents/registry/subagent-registry-requester-yield.test-support.js");
      const transfer = createRequesterInitialTransferFixture(runs, persistOrThrow);
      const markYield = vi
        .spyOn(registry, "markRequesterTurnYielded")
        .mockImplementation((claim) =>
          markRequesterTurnYieldedWithAuthority({ ...claim, runs, transfer }),
        );
      const settle = vi
        .spyOn(registry, "settleRequesterAfterSessionSpawns")
        .mockImplementation((claim) =>
          settleRequesterTurnAfterSessionSpawns({ ...claim, runs, transfer, schedule }),
        );
      const acceptChild = (runId: string) => {
        const child = createSubagentRunRecord({
          runId,
          childSessionKey: `agent:main:subagent:${runId}`,
          requesterSessionKey: params.sessionKey,
          requesterAgentId: params.agentId,
          requesterTurnRunId: params.runId,
          expectsCompletionMessage: true,
          execution: { status: "running", startedAt: Date.now() },
          completion: { required: true },
          delivery: { status: "pending" },
        });
        runs.set(runId, child);
        return { runId, childSessionKey: child.childSessionKey, expectsCompletionMessage: true };
      };
      const replyOperation = createReplyOperation({
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        resetTriggered: false,
      });
      mockedClassifyAssistantFailoverReason.mockReturnValue("server_error");
      useOpenAIPlatformAuthFixture();
      mockedRunEmbeddedAttempt
        .mockImplementationOnce(async () => {
          const accepted = acceptChild("child-before-retry");
          expectDefined(runs.get(accepted.runId), "accepted child").execution = {
            status: "terminal",
            endedAt: Date.now(),
            outcome: { status: "ok" },
          };
          const assistant = makeAssistantMessageFixture({
            provider: "openai",
            api: "openai-responses",
            model: "gpt-5.6-luna",
            stopReason: "error",
            errorMessage: "Responses stream ended with unresolved tool calls",
            content: [],
          });
          return makeAttemptResult({
            agentHarnessId,
            terminal: { kind: "ok" },
            assistantTexts: [],
            currentAttemptAssistant: assistant,
            lastAssistant: assistant,
            acceptedSessionSpawns: [accepted],
          });
        })
        .mockImplementationOnce(async () => {
          const accepted = spawnOnRetry ? [acceptChild("child-after-retry")] : [];
          await markYield({
            requesterSessionKey: params.sessionKey,
            requesterAgentId: params.agentId,
            requesterTurnRunId: params.runId,
          });
          return makeAttemptResult({
            agentHarnessId,
            assistantTexts: [],
            yieldDetected: true,
            acceptedSessionSpawns: accepted,
          });
        });
      try {
        const result = await runEmbeddedAgent({
          ...params,
          provider: "openai",
          model: "gpt-5.6-luna",
          agentHarnessId,
          replyOperation,
          ...(outerCandidate ? { isFinalFallbackAttempt: false } : {}),
        });
        expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
        expect(result.meta.yielded).toBe(true);
        expect(result.requesterContinuationSettled).toBe(outerCandidate ? undefined : true);
        expect(result.acceptedSessionSpawns?.map((spawn) => spawn.runId).toSorted()).toEqual(
          [...runs.keys()].toSorted(),
        );
        for (const child of runs.values()) {
          if (outerCandidate) {
            expect(child).toMatchObject({
              requesterTurnRunId: params.runId,
              requesterTurnYielded: true,
            });
            expect(child.requesterSettleWake).toBeUndefined();
            expect(settle).not.toHaveBeenCalled();
            continue;
          }
          expect(child).toMatchObject({
            requesterTurnRunId: undefined,
            requesterTurnYielded: undefined,
            requesterSettleWake: {
              requesterYieldBatch: true,
              batchRunIds: [...runs.keys()].toSorted(),
            },
          });
        }
      } finally {
        replyOperation.complete();
        markYield.mockRestore();
        settle.mockRestore();
      }
    },
  );

  it("clientToolCalls takes precedence over yieldDetected", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        yieldDetected: true,
        clientToolCalls: [{ name: "hosted_tool", params: { arg: "value" } }],
      }),
    );

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-yield-vs-client-tool",
    });

    expect(result.meta.stopReason).toBe("tool_calls");
    expect(result.meta.pendingToolCalls).toHaveLength(1);
    const hostedToolCall = expectDefined(result.meta.pendingToolCalls![0], "hosted tool call");
    expect(hostedToolCall.name).toBe("hosted_tool");
    expect(result.payloads).toBeUndefined();
  });

  it("preserves order across multiple client tool calls in one attempt (#52288)", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        clientToolCalls: [
          { name: "create_graph", params: { nodes: ["a", "b"] } },
          { name: "activate_graph", params: {} },
          { name: "get_status", params: {} },
        ],
      }),
    );

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-multi-client-tool",
    });

    expect(result.meta.stopReason).toBe("tool_calls");
    expect(result.meta.pendingToolCalls).toHaveLength(3);
    expect(result.meta.pendingToolCalls!.map((c) => c.name)).toEqual([
      "create_graph",
      "activate_graph",
      "get_status",
    ]);
    const firstCall = expectDefined(result.meta.pendingToolCalls![0], "first pending tool call");
    expect(JSON.parse(firstCall.arguments)).toEqual({
      nodes: ["a", "b"],
    });
  });

  describe("yield with continuation evidence", () => {
    it.each(["accepted", "refused", "unregistered"] as const)(
      "uses the owner's message wait registration as continuation evidence (%s)",
      async (registration) => {
        const registry = await import("../subagents/registry/subagent-registry.test-helpers.js");
        const { createRequesterYieldCallback } =
          await import("../openclaw-tools.requester-yield.js");
        const { createSessionsYieldTool } = await import("../tools/sessions-yield-tool.js");
        const { buildEmbeddedRunPayloads } =
          await vi.importActual<typeof import("./run/payloads.js")>("./run/payloads.js");
        mockedBuildEmbeddedRunPayloads.mockImplementation(buildEmbeddedRunPayloads);
        const accepted = registration === "accepted";
        const finalText = "Continued after the rejected wait and completed the task.";
        const finalAssistant = makeAssistantMessageFixture({
          content: [{ type: "text", text: finalText }],
          stopReason: "stop",
        });
        const params = {
          ...createOverflowRunParams(state),
          sessionKey: "agent:main:subagent:message-wait",
          runId: "message-wait-run",
        };
        await registry.resetSubagentRegistryForTests({ persist: false });
        if (registration !== "unregistered") {
          await registry.addSubagentRunForTests(
            createSubagentRunRecord({
              runId: params.runId,
              childSessionKey: params.sessionKey,
              requesterSessionKey: "agent:main:parent",
              expectsCompletionMessage: true,
              execution: { status: "running" },
              completion: { required: true },
              delivery: { status: "pending" },
              suppressCompletionDelivery: registration === "refused",
            }),
          );
        }
        mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
          let yieldMessageWaitRegistered: boolean | undefined;
          const onYield = vi.fn(
            (_message: string, _acknowledgment?: string, registered?: boolean) => {
              yieldMessageWaitRegistered = registered;
            },
          );
          const tool = createSessionsYieldTool({
            sessionId: params.sessionId,
            claimYield: createRequesterYieldCallback({
              requesterSessionKey: params.sessionKey,
              requesterAgentId: params.agentId,
              requesterTurnRunId: params.runId,
            }),
            onYield,
          });
          const result = await tool.execute("yield-message", { waitFor: "message" });
          if (accepted) {
            expect(result.details).toEqual({ status: "yielded" });
            expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", undefined, true);
          } else {
            expect(result.details).toMatchObject({ status: "nothing_pending" });
            expect(onYield).not.toHaveBeenCalled();
            expect(yieldMessageWaitRegistered).toBeUndefined();
          }
          expect(
            registry.getSubagentRunByRunId(params.runId)?.requesterSettleWake?.pauseNotice,
          ).toEqual(
            registration === "accepted"
              ? { acknowledgment: "Paused awaiting continuation." }
              : undefined,
          );
          return makeAttemptResult({
            yieldDetected: onYield.mock.calls.length > 0,
            yieldMessageWaitRegistered,
            assistantTexts: accepted ? [] : [finalText],
            ...(!accepted
              ? { currentAttemptAssistant: finalAssistant, lastAssistant: finalAssistant }
              : {}),
          });
        });
        try {
          const result = await runEmbeddedAgent(params);
          if (accepted) {
            expect(result.meta.yielded).toBe(true);
            expect(result.meta.livenessState).toBe("paused");
            expect(result.payloads ?? []).toEqual([]);
          } else {
            expect(result.meta.yielded).toBeUndefined();
            expect(result.meta.livenessState).not.toBe("paused");
            expect(result.meta.continuationPending).toBeUndefined();
            expect(result.requesterContinuationSettled).toBeUndefined();
            expect(result.meta.finalAssistantVisibleText).toBe(finalText);
            expect(result.payloads).toEqual([expect.objectContaining({ text: finalText })]);
          }
        } finally {
          await registry.resetSubagentRegistryForTests({ persist: false });
        }
      },
    );

    it.each(["parallel", "sequential", "late registration"] as const)(
      "yields when spawn and yield share one model message while an earlier child runs (%s)",
      async (mode) => {
        const late = mode === "late registration";
        const order: string[] = [];
        const { internalRunsAfterOtherCalls } =
          await import("../../../packages/agent-core/src/internal-hooks.js");
        const { Agent } = await import("../../../packages/agent-core/src/agent.js");
        const { createAssistantMessageEventStream } =
          await import("../../../packages/llm-core/src/utils/event-stream.js");
        const registry = await import("../subagents/registry/subagent-registry.test-helpers.js");
        const { createRequesterYieldCallback } =
          await import("../openclaw-tools.requester-yield.js");
        const { createSessionsYieldTool } = await import("../tools/sessions-yield-tool.js");
        const params = {
          ...createOverflowRunParams(state),
          sessionKey: "agent:main:main",
          runId: "later-parent-turn",
        };
        const child = (runId: string, requesterTurnRunId?: string) =>
          createSubagentRunRecord({
            runId,
            childSessionKey: `agent:main:subagent:${runId}`,
            requesterSessionKey: params.sessionKey,
            requesterAgentId: params.agentId,
            requesterTurnRunId,
            expectsCompletionMessage: true,
            execution: { status: "running", startedAt: Date.now() },
            completion: { required: true },
            delivery: { status: "pending" },
          });
        await registry.resetSubagentRegistryForTests({ persist: false });
        await registry.addSubagentRunForTests({
          ...child("earlier-child"),
          requesterSettleWake: { status: "pending", attemptCount: 0 },
        });
        mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
          let yielded = false;
          const accepted = {
            runId: "new-child",
            childSessionKey: "agent:main:subagent:new-child",
            expectsCompletionMessage: true,
          };
          const yieldClaimed = createDeferred();
          const spawn = {
            name: "sessions_spawn",
            label: "spawn",
            description: "spawn",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              await (late ? yieldClaimed.promise : setImmediate());
              await registry.addSubagentRunForTests(child("new-child", params.runId));
              order.push("spawn");
              return {
                content: [{ type: "text", text: "accepted" }],
                details: { status: "accepted", ...accepted },
              };
            },
          };
          const claimYield = expectDefined(
            createRequesterYieldCallback({
              requesterSessionKey: params.sessionKey,
              requesterAgentId: params.agentId,
              requesterTurnRunId: params.runId,
            }),
            "requester yield claim",
          );
          const yieldTool = createSessionsYieldTool({
            sessionId: params.sessionId,
            claimYield: async (intent) => {
              try {
                return await claimYield(intent);
              } finally {
                order.push("yield");
                yieldClaimed.resolve();
              }
            },
            onYield: () => {
              yielded = true;
            },
          });
          let requests = 0;
          const agent = new Agent({
            toolExecution: late ? "parallel" : mode,
            initialState: {
              tools: [
                spawn,
                late ? { ...yieldTool, [internalRunsAfterOtherCalls]: false } : yieldTool,
              ] as never,
            },
            streamFn: () => {
              requests++;
              const stream = createAssistantMessageEventStream();
              const message = makeAssistantMessageFixture(
                requests === 1
                  ? {
                      stopReason: "toolUse",
                      content: [
                        {
                          type: "toolCall",
                          id: "spawn-call",
                          name: "sessions_spawn",
                          arguments: {},
                        },
                        {
                          type: "toolCall",
                          id: "yield-call",
                          name: "sessions_yield",
                          arguments: { acknowledgment: "Waiting." },
                        },
                      ],
                    }
                  : { stopReason: "stop", content: [{ type: "text", text: "end" }] },
              );
              stream.push({ type: "done", reason: message.stopReason as never, message });
              return stream as never;
            },
          });
          await agent.prompt("go");
          expect(yielded).toBe(true);
          expect(order).toEqual(late ? ["yield", "spawn"] : ["spawn", "yield"]);
          if (late) {
            expect(
              registry.getSubagentRunByRunId("new-child")?.requesterTurnYielded,
            ).toBeUndefined();
          }
          return makeAttemptResult({
            yieldDetected: yielded,
            assistantTexts: [],
            acceptedSessionSpawns: [accepted],
          });
        });
        try {
          const result = await runEmbeddedAgent(params);
          expect(result.meta.yielded).toBe(true);
          expect(result.requesterContinuationSettled).toBe(true);
          expect(registry.getSubagentRunByRunId("new-child")).toMatchObject({
            requesterTurnRunId: undefined,
            requesterTurnYielded: undefined,
            requesterSettleWake: {
              status: "pending",
              requesterYieldBatch: true,
              requesterRunId: params.runId,
              batchRunIds: ["new-child"],
            },
          });
        } finally {
          await registry.resetSubagentRegistryForTests({ persist: false });
        }
      },
    );

    it("rejects an unregistered accepted child instead of silently yielding", async () => {
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({
          yieldDetected: true,
          assistantTexts: [],
          acceptedSessionSpawns: [
            {
              runId: "missing-child-run",
              childSessionKey: "agent:main:subagent:missing",
              expectsCompletionMessage: true,
            },
          ],
        }),
      );
      await expect(
        runEmbeddedAgent({
          ...createOverflowRunParams(state),
          runId: "run-yield-missing-child",
        }),
      ).rejects.toThrow("accepted continuation children could not transfer terminal delivery");
    });

    it("yield with async started tool — diagnostic suppressed", async () => {
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({
          yieldDetected: true,
          assistantTexts: [],
          toolMetas: [{ toolName: "my_async_tool", asyncStarted: true }],
        }),
      );

      const result = await runEmbeddedAgent({
        ...createOverflowRunParams(state),
        runId: "run-yield-async-tool-suppressed",
      });

      expect(result.payloads).toBeUndefined();
      expect(result.meta.stopReason).toBe("end_turn");
      expect(result.meta.yielded).toBe(true);
    });

    it("preserves runtime continuation when a non-announcing collector was also accepted", async () => {
      mockedRunEmbeddedAttempt.mockResolvedValueOnce(
        makeAttemptResult({
          yieldDetected: true,
          assistantTexts: [],
          runtimeContinuationStarted: true,
          acceptedSessionSpawns: [
            {
              runId: "collector-run",
              childSessionKey: "agent:main:subagent:collector",
              expectsCompletionMessage: false,
            },
          ],
        }),
      );

      const result = await runEmbeddedAgent({
        ...createOverflowRunParams(state),
        runId: "run-yield-runtime-continuation-suppressed",
      });

      expect(result.payloads).toBeUndefined();
      expect(result.meta.stopReason).toBe("end_turn");
      expect(result.meta.yielded).toBe(true);
      expect(result.meta.replayInvalid).toBe(true);
      expect(result.requesterContinuationSettled).toBeUndefined();
    });
  });

  it("does not announce a scheduler-owned yield as the automation's reply", async () => {
    const { createRequesterYieldCallback } = await import("../openclaw-tools.requester-yield.js");
    const { createSessionsYieldTool } = await import("../tools/sessions-yield-tool.js");
    const params = { ...createOverflowRunParams(state), runId: "scheduled-turn" };
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      const onYield = vi.fn();
      const tool = createSessionsYieldTool({
        sessionId: params.sessionId,
        claimYield: createRequesterYieldCallback({
          requesterSessionKey: params.sessionKey,
          requesterAgentId: params.agentId,
          scheduledToolTargets: { placement: "in-session" },
          claimYieldCompletion: () => true,
        }),
        onYield,
      });
      const handoff = await tool.execute("yield", {});
      expect(handoff.details).toMatchObject({ status: "yielded" });
      return makeAttemptResult({
        yieldDetected: onYield.mock.calls.length > 0,
        assistantTexts: [],
      });
    });

    const result = await runEmbeddedAgent(params);
    expect(result.meta).toMatchObject({ yielded: true, stopReason: "end_turn" });
    expect(result.payloads).toBeUndefined();
  });
});
