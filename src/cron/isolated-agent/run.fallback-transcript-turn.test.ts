import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { createEmbeddedRunSessionPromptState } from "../../agents/embedded-agent-runner/run/session-prompt-state.js";
import { FailoverError } from "../../agents/failover-error.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  loadRunCronIsolatedAgentTurn,
  runEmbeddedAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const run = await loadRunCronIsolatedAgentTurn();
const PRIMARY = "openai/gpt-5.4";
const FALLBACK = "anthropic/claude-sonnet-4-6";

setupRunCronIsolatedAgentTurnSuite({ fast: true });
it.each([
  { dispatched: false, compacted: false },
  { dispatched: true, compacted: false },
  { dispatched: true, compacted: true },
])(
  "preserves the cron turn on timeout fallback (dispatched: $dispatched, compacted: $compacted)",
  async ({ dispatched, compacted }) => {
    const actual = await vi.importActual<typeof import("../../agents/model-fallback-runner.js")>(
      "../../agents/model-fallback-runner.js",
    );
    runWithModelFallbackMock.mockImplementation(actual.runWithModelFallback);
    const userKeys: string[] = [];
    const onExecutionPhase = vi.fn();
    runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentInternalParams) => {
      const recorder = expectDefined(params.userTurnTranscriptRecorder, "candidate recorder");
      const message = expectDefined(await recorder.resolveMessage(), "scheduled user input");
      userKeys.push(expectDefined(message.idempotencyKey, "scheduled user key"));
      if (`${params.provider}/${params.model}` === PRIMARY) {
        params.onExecutionPhase?.({ phase: "assistant_output_started" });
        recorder.markRuntimePersisted?.(message);
        if (dispatched) {
          recorder.markSentToProvider?.();
        }
        if (compacted) {
          const target = expectDefined(params.sessionTarget, "scheduled target");
          params.onCompactionAccounting?.({
            kind: "durable",
            count: 1,
            hostCompactionCommitted: true,
            previousSessionId: params.sessionId,
            target: {
              agentId: expectDefined(params.agentId, "agent"),
              sessionKey: expectDefined(params.sessionKey, "run key"),
              storePath: expectDefined(target.storePath, "session store"),
              sessionId: "compacted-report",
            },
          });
        }
        throw new FailoverError("LLM request timed out.", {
          reason: "timeout",
          provider: params.provider ?? "openai",
          model: params.model ?? "gpt-5.4",
        });
      }
      expect(params.modelWorkState?.hasModelWork).toBe(true);
      const sessionKey = expectDefined(params.sessionKey, "fallback session key");
      await using promptState = await createEmbeddedRunSessionPromptState({
        runParams: { ...params, sessionFile: params.sessionFile ?? sessionKey },
        sessionAgentId: params.agentId ?? "main",
        resolvedSessionKey: sessionKey,
        lifecycleGeneration: "cron-fallback-turn",
        onInterrupt: () => {},
      });
      expect(promptState.activePrompt).toMatchObject({
        internal: false,
        persisted: true,
        override: undefined,
      });
      expect(promptState.suppressNextUserMessagePersistence).toBe(true);
      return { payloads: [{ text: "fallback report" }], meta: { agentMeta: {} } };
    });
    const job = makeIsolatedAgentJobFixture({
      payload: { kind: "agentTurn", message: "Report.", fallbacks: [FALLBACK] },
    });
    const result = await run(makeIsolatedAgentParamsFixture({ job, onExecutionPhase }));
    expect(result.status).toBe("ok");
    const calls = runEmbeddedAgentMock.mock.calls.map(([params]) => params);
    expect(calls.map((call) => `${call.provider}/${call.model}`)).toEqual([PRIMARY, FALLBACK]);
    const [primary, fallback] = calls;
    expect(onExecutionPhase).toHaveBeenCalledExactlyOnceWith({
      jobId: "test-job",
      agentId: "default",
      sessionId: primary?.sessionId,
      sessionKey: primary?.sessionKey,
      phase: "assistant_output_started",
      provider: "openai",
      model: "gpt-5.4",
    });
    expect(fallback?.userTurnTranscriptRecorder).toBe(primary?.userTurnTranscriptRecorder);
    const expectedId = compacted ? "compacted-report" : primary?.sessionId;
    expect(fallback?.sessionId).toBe(expectedId);
    expect(fallback?.sessionTarget).toMatchObject({
      sessionId: expectedId,
      sessionKey: primary?.sessionKey,
    });
    expect(fallback?.runId).toBe(primary?.runId);
    expect(userKeys).toEqual([userKeys[0], userKeys[0]]);
    const requestedModel = { requestedProvider: "openai", requestedModel: "gpt-5.4" };
    expect(calls.map((call) => call.modelRoutingProvenance)).toMatchObject([
      { ...requestedModel, stage: "initial" },
      { ...requestedModel, stage: "fallback", fallbackReason: "timeout" },
    ]);
  },
);
