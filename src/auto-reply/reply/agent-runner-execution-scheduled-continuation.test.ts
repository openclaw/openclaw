import { describe, expect, it } from "vitest";
import { withContinuationOpts } from "../../agents/agent-tools.options.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { createOpenClawContinuationTools } from "../../agents/openclaw-tools.continuation.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  getExecuteAgentTurnForTest,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  useProductionEmbeddedRunExecutionParamsForTest,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();

describe("turn answered only through message", () => {
  it("carries its continue_work election to the settled turn", async () => {
    const sessionKey = "agent:main:discord:channel:room";
    await useProductionEmbeddedRunExecutionParamsForTest();
    state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
      runFallbackCandidate(params, "anthropic", "claude"),
    );
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (runParams: RunEmbeddedAgentInternalParams) => {
        runParams.continueWorkOpts?.requestContinuation({
          reason: "next step",
          delaySeconds: 30,
        });
        return { payloads: undefined, meta: {} };
      },
    );
    const params = createMinimalRunAgentTurnParams({
      followupRun: createFollowupRun({
        sessionKey,
        config: { agents: { defaults: { continuation: { enabled: true } } } },
      }),
    });
    params.sessionKey = sessionKey;

    const result = await (await getExecuteAgentTurnForTest())(params);

    expect(result).toMatchObject({
      kind: "success",
      continueWorkRequests: [{ reason: "next step", delaySeconds: 30 }],
    });
  });
});

describe("scheduled turn in a shared session", () => {
  // A main or session:<key> job runs as a reply turn of that session (the room heartbeat): the
  // reply pipeline settles its continue_work elections and drains its delegates after the turn.
  it("keeps the continuation tools the reply pipeline services", async () => {
    const sessionKey = "agent:main:discord:channel:room";
    await useProductionEmbeddedRunExecutionParamsForTest();
    state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
      runFallbackCandidate(params, "anthropic", "claude"),
    );
    const followupRun = createFollowupRun({
      sessionKey,
      config: { agents: { defaults: { continuation: { enabled: true } } } },
    });
    followupRun.run.scheduledAutomation = {
      ...TEST_SCHEDULED_TURN,
      job: makeCronJob({ sessionTarget: `session:${sessionKey}`, wakeMode: "now" }),
    };
    let toolNames: string[] | undefined;
    let fixedListingWork: { details?: unknown } | undefined;
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (runParams: RunEmbeddedAgentInternalParams) => {
        expect(runParams).toMatchObject({ trigger: "cron", jobId: expect.any(String) });
        // The run's own parameters through the gate and factory that build its continuation tools.
        const gate = {
          trigger: runParams.trigger,
          jobId: runParams.jobId,
          disableContinuationTools: runParams.disableContinuationTools,
          drainsContinuationDelegateQueue: runParams.drainsContinuationDelegateQueue,
          continueWorkOpts: runParams.continueWorkOpts,
          requestCompactionOpts: runParams.requestCompactionOpts,
        };
        const base = {
          config: runParams.config,
          agentSessionKey: runParams.sessionKey,
          sessionId: runParams.sessionId,
          runId: runParams.runId,
        };
        toolNames = createOpenClawContinuationTools(withContinuationOpts(gate, base)).map(
          (tool) => tool.name,
        );
        // A fixed listing names the tools of a refused turn too, so call one: it must schedule.
        const work = createOpenClawContinuationTools(
          withContinuationOpts(gate, { ...base, fixedToolListing: true }),
        ).find((tool) => tool.name === "continue_work");
        fixedListingWork = await work?.execute("call-scheduled-work", {
          reason: "next heartbeat step",
          delaySeconds: 1,
        });
        return { payloads: [], meta: {} };
      },
    );
    const params = createMinimalRunAgentTurnParams({ followupRun });
    params.sessionKey = sessionKey;

    const result = await (await getExecuteAgentTurnForTest())(params);

    expect(result.kind).toBe("success");
    expect(toolNames).toEqual(["continue_work", "continue_delegate", "request_compaction"]);
    expect(fixedListingWork?.details).toMatchObject({ status: "scheduled" });
    expect(fixedListingWork?.details).not.toHaveProperty("gated");
  });
});
