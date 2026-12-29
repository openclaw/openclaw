import { describe, expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  getFinishedSession,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { awaitExecsForYield, maybeNotifyOnExit } from "../../agents/bash-tools.exec-notify.js";
import { settleExecProcessExit } from "../../agents/bash-tools.exec-settlement.js";
import { createProcessTool } from "../../agents/bash-tools.process.js";
import type { RunModelWorkState } from "../../agents/embedded-agent-runner/run/retry-budget.js";
import { FailoverError } from "../../agents/failover-error.js";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../../agents/test-helpers/model-fallback-runner.test-support.js";
import { createToolTerminalObserver } from "../../agents/tool-terminal-outcome.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();
const runtimeAuthority = {
  version: 1,
  runtimeId: "codex",
  namespace: "codex.apps",
  payload: { version: 1 },
};
const runJob = (job: Record<string, unknown>) =>
  runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({ job: makeIsolatedAgentJobFixture(job) }),
  );
describe("runCronIsolatedAgentTurn — payload.fallbacks", () => {
  setupRunCronIsolatedAgentTurnSuite({ fast: true });

  it("forwards reauthorization recovery after an explicit tools cap clears app authority", async () => {
    harness.mockRunCronFallbackPassthrough();
    harness.resolveEffectiveAgentRuntimeMock.mockReturnValue("codex");

    const result = await runJob({
      ownerProfileId: "legacy-owner",
      createdActor: { type: "human", source: "profile", id: "legacy-owner" },
      runtimeAuthorityRecoveryRequired: true,
      payload: { kind: "agentTurn", message: "use calendar", toolsAllow: ["read"] },
    });

    expect(result.status).toBe("ok");
    expect(harness.runEmbeddedAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ scheduledRuntimeAuthorityRecoveryRequired: true }),
    );
  });

  it("does not reuse ambient credentials after human ownership transfer", async () => {
    const result = await runJob({
      ownerProfileId: "new-human-owner",
      ownerTransferPending: true,
      runtimeAuthorityRecoveryRequired: true,
    });
    expect(result.status).toBe("error");
    expect(result.error).toContain("new owner who has not accepted it");
    expect(harness.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(harness.runCliAgentMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a different embedded runtime", runtime: "openclaw", cli: false },
    { name: "a CLI execution path", runtime: "codex", cli: true },
  ])("fails closed before executing stored Codex authority on $name", async ({ runtime, cli }) => {
    harness.mockRunCronFallbackPassthrough();
    harness.resolveEffectiveAgentRuntimeMock.mockReturnValue(runtime);
    harness.isCliProviderMock.mockReturnValue(cli);

    const result = await runJob({ runtimeAuthority });

    expect(result.status).toBe("error");
    expect(result.error).toContain("authority captured for the codex runtime");
    expect(harness.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(harness.runCliAgentMock).not.toHaveBeenCalled();
  });

  it.each([
    { fallback: "claude-cli", outcome: "throw", expected: "CLI launch failed" },
    { fallback: "anthropic", outcome: "write", expected: "session write failed" },
    { fallback: "claude-cli", outcome: "ok", expected: "allowlist miss" },
    { fallback: "anthropic", outcome: "ok", expected: "allowlist miss" },
    {
      fallback: "claude-cli",
      outcome: "error",
      expected: "cron isolated run failed: fallback failed",
    },
    {
      fallback: "anthropic",
      outcome: "error",
      expected: "cron isolated run failed: fallback failed",
    },
  ])(
    "reports an embedded denial alongside the selected $fallback result ($outcome)",
    async ({ fallback, outcome, expected }) => {
      const { resolveCronPayloadOutcome } =
        await vi.importActual<typeof import("./helpers.js")>("./helpers.js");
      harness.resolveCronPayloadOutcomeMock.mockImplementation(resolveCronPayloadOutcome);
      harness.isCliProviderMock.mockImplementation((provider: string) => provider === "claude-cli");
      harness.runEmbeddedAgentMock.mockImplementationOnce(
        async ({ modelWorkState }: { modelWorkState: RunModelWorkState }) => {
          modelWorkState.pendingCronExecDenial = {
            kind: "execution_denied",
            source: "tool",
            toolName: "exec",
            code: "SYSTEM_RUN_DENIED",
            message: "allowlist miss",
            fatalForCron: true,
          };
          throw new Error("primary failed");
        },
      );
      const runner =
        fallback === "claude-cli" ? harness.runCliAgentMock : harness.runEmbeddedAgentMock;
      if (outcome === "throw") {
        runner.mockRejectedValueOnce(new Error("CLI launch failed"));
      } else {
        runner.mockResolvedValueOnce({
          payloads: [{ text: "done" }],
          meta: {
            agentMeta: {},
            error:
              outcome === "error"
                ? { kind: "incomplete_turn", message: "fallback failed", fallbackSafe: false }
                : undefined,
          },
        });
      }
      harness.runWithModelFallbackMock.mockImplementation(
        async (params: TestModelFallbackRunnerParams) => {
          await expect(runInitialModelFallbackAttempt(params)).rejects.toThrow("primary failed");
          const result = await runFallbackModelAttempt(
            params,
            fallback,
            "fallback-model",
            "unknown",
          );
          if (outcome === "write") {
            harness.patchSessionEntryMock.mockRejectedValueOnce(new Error("session write failed"));
          }
          return {
            result,
            provider: fallback,
            model: "fallback-model",
            attempts: [],
          };
        },
      );
      const result = await runJob({});
      expect(harness.runCliAgentMock).toHaveBeenCalledTimes(fallback === "claude-cli" ? 1 : 0);
      expect(result).toMatchObject({
        status: "error",
        error: expect.stringContaining(expected),
        ...(outcome === "throw" || outcome === "write" ? {} : { outputText: expected }),
        diagnostics: {
          ...(outcome === "throw" || outcome === "write" ? { summary: expected } : {}),
          entries: expect.arrayContaining([
            expect.objectContaining({ source: "tool", message: "allowlist miss" }),
          ]),
        },
      });
    },
  );

  it.each([
    { exitCode: 0, yielded: false, clear: false, failAfterPoll: true },
    { exitCode: 0, yielded: true, clear: false },
    { exitCode: 1, yielded: true, clear: false },
    { exitCode: 0, yielded: false, clear: false },
    { exitCode: 1, yielded: false, clear: false },
    { exitCode: 0, yielded: false, clear: true },
    { exitCode: 1, yielded: false, clear: true },
  ])(
    "settles a background replacement before cron completes (exit $exitCode, yielded=$yielded, clear=$clear, failAfterPoll=$failAfterPoll)",
    async ({ exitCode, yielded, clear, failAfterPoll = false }) => {
      harness.mockRunCronFallbackPassthrough();
      const session = createProcessSessionFixture({
        id: `cron-recovery-${exitCode}`,
        backgrounded: true,
      });
      harness.runEmbeddedAgentMock.mockImplementationOnce(
        async ({ agentId, sessionKey, modelWorkState }) => {
          session.agentId = agentId;
          session.sessionKey = sessionKey;
          session.scopeKey = sessionKey;
          session.finalizing = true;
          addSession(session);
          const observe = createToolTerminalObserver("cron-yield", modelWorkState);
          observe({
            toolName: "exec",
            outcome: "failure",
            failure: { errorCode: "SYSTEM_RUN_DENIED", error: "allowlist miss" },
          });
          observe({
            toolName: "exec",
            outcome: "success",
            result: { details: { status: "running", sessionId: session.id } },
          });
          session.notifyOnExit = yielded;
          if (yielded) {
            await awaitExecsForYield([session]);
          }
          await settleExecProcessExit({
            session,
            outcome: {
              status: "completed",
              exitCode,
              exitSignal: null,
              exitReason: "exit",
              durationMs: 1,
              aggregated: "",
              timedOut: false,
            },
            notifyOnExit: async (finished, status) => {
              if (failAfterPoll) {
                const tool = createProcessTool({ agentId, sessionKey, scopeKey: sessionKey });
                const args = { action: "poll", sessionId: session.id };
                const result = await tool.execute("early-poll", args);
                expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
                observe({ toolName: "process", outcome: "success", arguments: args, result });
                finished.finalizationFailed = true;
              }
              await maybeNotifyOnExit(finished, status, false);
            },
            failureOutcome: (error) => {
              throw error;
            },
          });
          expect(session.sessionKey).toBeUndefined();
          if (clear) {
            const tool = createProcessTool({ agentId, sessionKey, scopeKey: sessionKey });
            await tool.execute("clear-replacement", { action: "clear", sessionId: session.id });
            expect(getFinishedSession(session.id)).toBeUndefined();
          }
          return { payloads: yielded ? [] : [{ text: "done" }], meta: { yielded, agentMeta: {} } };
        },
      );
      harness.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "done" }],
        meta: { agentMeta: {} },
      });
      try {
        const result = await runJob({});
        expect(harness.runEmbeddedAgentMock).toHaveBeenCalledTimes(yielded ? 2 : 1);
        expect(result.status).toBe(exitCode === 0 && !failAfterPoll ? "ok" : "error");
        if (exitCode !== 0 || failAfterPoll) {
          expect(result.error).toContain("allowlist miss");
        }
      } finally {
        deleteSession(session.id);
      }
    },
  );

  it("does not persist an authority-incompatible fallback on the run continuation", async () => {
    harness.resolveEffectiveAgentRuntimeMock.mockImplementation(
      ({ provider }: { provider: string }) => (provider === "openai" ? "codex" : "openclaw"),
    );
    harness.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("primary failed"));
    harness.runWithModelFallbackMock.mockImplementation(
      async (params: TestModelFallbackRunnerParams) => {
        await expect(runInitialModelFallbackAttempt(params)).rejects.toThrow("primary failed");
        return await runFallbackModelAttempt(params, "anthropic", "claude-sonnet-4-6", "unknown");
      },
    );

    const result = await runJob({ runtimeAuthority });

    expect(result.status).toBe("error");
    expect(result.error).toContain("authority captured for the codex runtime");
    const persistedRunRows = await Promise.all(
      harness.patchSessionEntryMock.mock.calls.flatMap((call, index) => {
        const scope = call[0] as { sessionKey?: string };
        const callResult = harness.patchSessionEntryMock.mock.results[index];
        return scope.sessionKey?.includes(":run:") && callResult?.type === "return"
          ? [callResult.value]
          : [];
      }),
    );
    expect(persistedRunRows).not.toHaveLength(0);
    for (const persistedRunRow of persistedRunRows) {
      expect(persistedRunRow).toMatchObject({ modelProvider: "openai", model: "gpt-5.4" });
    }
  });

  it("preserves saved Access when an embedded fallback repairs its own request", async () => {
    const actual = await vi.importActual<typeof import("../../agents/model-fallback-runner.js")>(
      "../../agents/model-fallback-runner.js",
    );
    harness.runWithModelFallbackMock.mockImplementation(actual.runWithModelFallback);
    const cronSession = harness.makeCronSession({
      sessionEntry: harness.makeCronSessionEntry({
        modelProvider: "openai",
        model: "gpt-5.4",
        cyberAccessProgram: "daybreak_blue",
      }),
      isNewSession: false,
    });
    harness.resolveCronSessionMock.mockReturnValue(cronSession);
    harness.runEmbeddedAgentMock.mockImplementation(async (params) => {
      if (params.model === "gpt-5.4") {
        throw new FailoverError("LLM request timed out.", {
          reason: "timeout",
          provider: "openai",
          model: "gpt-5.4",
        });
      }
      expect(params.modelRoutingProvenance?.stage).toBe("fallback");
      return {
        payloads: [{ text: "fallback report" }],
        meta: {
          agentMeta: {
            sessionId: params.sessionId,
            provider: "openai",
            model: "gpt-5.2",
            cyberAccessProgramRepair: { previous: "daybreak_blue", program: "standard" },
          },
        },
      };
    });
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        cfg: {
          agents: { defaults: { model: { primary: "openai/gpt-5.4" } } },
        },
        job: makeIsolatedAgentJobFixture({
          payload: { kind: "agentTurn", message: "Report.", fallbacks: ["openai/gpt-5.2"] },
          delivery: { mode: "none" },
        }),
      }),
    );
    expect(result.status, result.error).toBe("ok");
    expect(harness.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
    expect(cronSession.sessionEntry).toMatchObject({
      modelProvider: "openai",
      model: "gpt-5.2",
      cyberAccessProgram: "daybreak_blue",
    });
  });

  it("uses default subagent fallbacks ahead of a named agent's primary through the run path", async () => {
    harness.mockRunCronFallbackPassthrough();
    const research = {
      model: { primary: "anthropic/claude-opus-4-6", fallbacks: ["openai/gpt-5.4"] },
    };
    harness.resolveAgentConfigMock.mockReturnValue(research);

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        agentId: "research",
        cfg: {
          agents: {
            defaults: {
              subagents: {
                model: {
                  primary: "kimi/kimi-code",
                  fallbacks: ["openai/gpt-5.2", "zai/glm-5"],
                },
              },
            },
            entries: { research },
          },
        },
      }),
    );

    expect(result.status).toBe("ok");
    expect(harness.runWithModelFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      fallbacksOverride: ["openai/gpt-5.2", "zai/glm-5"],
    });
    expect(harness.runEmbeddedAgentMock.mock.calls[0]?.[0]).toMatchObject({
      modelFallbacksOverride: ["openai/gpt-5.2", "zai/glm-5"],
    });
  });
});
