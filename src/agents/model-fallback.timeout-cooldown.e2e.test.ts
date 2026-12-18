import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./cli-runner/execute.test-support.js";
import { makeRunAgentAttemptParams } from "./command/attempt-execution.cli.test-support.js";
import { buildCommonCommandRunParams } from "./command/attempt-run-params.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./embedded-agent-runner/run/types.js";
import { resetFallbackSkipCacheForTest } from "./fallback-skip-cache.test-support.js";
import { AgentHarnessModelRequestPolicyError } from "./harness/errors.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import type { ModelFallbackStepFields } from "./model-fallback-observation.js";
import { createFallbackE2eMocks } from "./model-fallback.e2e.test-support.js";
import { createModelFallbackAttemptMocks } from "./model-fallback.run-embedded.attempts.test-support.js";
import {
  RATE_LIMIT_ERROR_MESSAGE,
  createEmbeddedFallbackEntryRunner,
  makeModelFallbackConfig,
  readFallbackUsageStats,
  withModelFallbackWorkspace,
  writeFallbackMultiProfileAuthStore,
} from "./model-fallback.run-embedded.e2e.test-support.js";
import { SettingsManager } from "./sessions/settings-manager.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

const runEmbeddedAttemptMock =
  vi.fn<(params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>>();
const fallbackMocks = createFallbackE2eMocks((params) => runEmbeddedAttemptMock(params));
// mock-isolation: keep model config writes out of the isolated fallback workspace.
vi.mock("./models-config.js", () => ({
  ensureOpenClawModelsJson: vi.fn(async () => ({ wrote: false })),
}));

let runPreparedCliAgent: typeof import("./cli-runner.js").runPreparedCliAgent;
let runEmbeddedEntryFallback: Awaited<ReturnType<typeof createEmbeddedFallbackEntryRunner>>;

beforeAll(async () => {
  fallbackMocks.install();
  runEmbeddedEntryFallback = await createEmbeddedFallbackEntryRunner();
  runPreparedCliAgent = wrapPreparedCliRunWithTestAdmission(
    (await import("./cli-runner.js")).runPreparedCliAgent,
  );
});

beforeEach(() => {
  resetFallbackSkipCacheForTest();
  runEmbeddedAttemptMock.mockReset();
  fallbackMocks.clear();
});

function expectAttemptOrder(expected: Array<[string, string]>) {
  expect(runEmbeddedAttemptMock.mock.calls.map(([p]) => [p.provider, p.authProfileId])).toEqual(
    expected,
  );
}

it.each(["idle", "request", "backup-profile", "fallback-model"] as const)(
  "records timeout cooldown only with an alternative: %s",
  async (scenario) => {
    await withModelFallbackWorkspace(async (workspace) => {
      const cfg = makeModelFallbackConfig();
      const hasBackup = scenario === "backup-profile";
      const hasFallback = scenario === "fallback-model";
      cfg.agents!.defaults!.model = {
        primary: "openai/mock-1",
        fallbacks: hasFallback ? ["groq/mock-2"] : [],
      };
      cfg.auth = { order: { openai: hasBackup ? ["openai:p1", "openai:p2"] : ["openai:p1"] } };
      await writeFallbackMultiProfileAuthStore(workspace.agentDir, { openAiProfileCount: 2 });
      runEmbeddedAttemptMock.mockImplementation(async ({ provider, modelId }) => {
        const failed = runEmbeddedAttemptMock.mock.calls.length === 1;
        const assistant = buildEmbeddedRunnerAssistant({
          provider,
          model: modelId,
          stopReason: failed ? (scenario === "request" ? "error" : "aborted") : "stop",
          content: failed ? [] : [{ type: "text", text: "recovered" }],
          ...(failed ? { errorMessage: "LLM request timed out." } : {}),
        });
        return makeEmbeddedRunnerAttempt({
          providerRetryMaxRetries: 0,
          terminal:
            failed && scenario !== "request"
              ? { kind: "timeout", phase: "prompt", source: "idle", aborted: true }
              : { kind: "ok" },
          lastAssistant: assistant,
          assistantTexts: failed ? [] : ["recovered"],
        });
      });
      const run = async (name: string) => {
        const work = new AsyncWorkScope();
        try {
          return await work.run(() => runEmbeddedEntryFallback(workspace, name, { config: cfg }));
        } finally {
          await work.drain();
        }
      };

      await run(`timeout-${scenario}`).catch(() => undefined);
      const stats = (await readFallbackUsageStats(workspace.agentDir))["openai:p1"];
      if (hasBackup || hasFallback) {
        expect(stats?.cooldownReason).toBe("timeout");
        expect(stats?.cooldownUntil).toBeGreaterThan(Date.now());
        expectAttemptOrder([
          ["openai", "openai:p1"],
          hasBackup ? ["openai", "openai:p2"] : ["groq", "groq:p1"],
        ]);
      } else {
        expect(stats?.cooldownUntil).toBeUndefined();
        expect(stats?.failureCounts?.timeout).toBeUndefined();
        for (const name of ["following", "concurrent-peer"]) {
          const result = await run(`${name}-${scenario}`);
          expect(result.result.payloads?.[0]?.text).toBe("recovered");
        }
        expectAttemptOrder(Array.from({ length: 3 }, () => ["openai", "openai:p1"]));
      }
    });
  },
);

it.each(["persistent", "brief"] as const)(
  "recovers a refused primary without rotating or cooling its accounts (%s outage)",
  async (outage) => {
    await withModelFallbackWorkspace(async (workspace) => {
      const cfg = makeModelFallbackConfig();
      cfg.auth = { order: { openai: ["openai:p1", "openai:p2"] } };
      await writeFallbackMultiProfileAuthStore(workspace.agentDir, { openAiProfileCount: 2 });
      const providerRetry = SettingsManager.inMemory().getProviderRetrySettings();
      let restored = false;
      let primaryRequests = 0;
      runEmbeddedAttemptMock.mockImplementation(async ({ provider, modelId }) => {
        const primary = provider === "openai";
        if (primary) {
          primaryRequests += 1;
        }
        const failed = primary && !restored && (outage === "persistent" || primaryRequests === 1);
        const text = primary ? "Primary recovered" : "Backup answered";
        return makeEmbeddedRunnerAttempt({
          providerRetryMaxDelayMs: providerRetry.maxRetryDelayMs,
          providerRetryMaxRetries: providerRetry.maxRetries,
          lastAssistant: buildEmbeddedRunnerAssistant({
            provider,
            model: modelId,
            stopReason: failed ? "error" : "stop",
            content: failed ? [] : [{ type: "text", text }],
            ...(failed
              ? {
                  errorMessage: "Connection error.",
                  errorCode: "ECONNREFUSED",
                  diagnostics: [
                    {
                      type: "provider_transport_failure",
                      timestamp: Date.now(),
                      error: { message: "connect ECONNREFUSED" },
                      details: { eventsEmitted: false, phase: "before_message_stream_start" },
                    },
                  ],
                }
              : {}),
          }),
          assistantTexts: failed ? [] : [text],
        });
      });
      const first = await runEntryGuard(workspace, `refused-${outage}`, {
        config: cfg,
        timeoutMs: 60_000,
      });
      expect(first.result.payloads?.[0]?.text).toBe(
        outage === "persistent" ? "Backup answered" : "Primary recovered",
      );
      expectAttemptOrder(
        outage === "persistent"
          ? [
              ["openai", "openai:p1"],
              ["openai", "openai:p1"],
              ["openai", "openai:p1"],
              ["groq", "groq:p1"],
            ]
          : [
              ["openai", "openai:p1"],
              ["openai", "openai:p1"],
            ],
      );
      const stats = (await readFallbackUsageStats(workspace.agentDir))["openai:p1"];
      expect(stats?.cooldownUntil).toBeUndefined();
      expect(stats?.failureCounts?.timeout).toBeUndefined();
      restored = true;
      const next = await runEntryGuard(workspace, `restored-${outage}`, {
        config: cfg,
        timeoutMs: 60_000,
      });
      expect(next.result.payloads?.[0]?.text).toBe("Primary recovered");
      expect(runEmbeddedAttemptMock.mock.lastCall?.[0].provider).toBe("openai");
      expect(runEmbeddedAttemptMock.mock.lastCall?.[0].authProfileId).toBe("openai:p1");
    });
  },
);

it.each(["embedded", "cli", "cli-thinking", "cli-thinking-tokens"] as const)(
  "preserves recovery across fallback candidates after replay-safe work and resets next turn (%s)",
  async (source) => {
    await withModelFallbackWorkspace(async (workspace) => {
      const primaryProvider = source !== "embedded" ? "claude-cli" : "openai";
      const cfg = makeModelFallbackConfig(primaryProvider);
      cfg.agents!.defaults!.model = {
        primary: `${primaryProvider}/mock-1`,
        fallbacks: ["groq/mock-2", "groq/mock-3"],
      };
      cfg.auth = { order: { openai: ["openai:p1"] } };
      cfg.models!.providers!.groq!.models.push(
        modelDefinition("mock-3", {
          name: "Mock 3",
          reasoning: false,
          contextWindow: 16_000,
          maxTokens: 2048,
        }),
      );
      await writeFallbackMultiProfileAuthStore(workspace.agentDir);
      let priorWork = true;
      let backupRequests = 0;
      const attempts: Array<[string, string]> = [];
      const cliPhases: string[] = [];
      const options: Parameters<typeof runEmbeddedEntryFallback>[2] = {
        config: cfg,
        primaryProvider,
        timeoutMs: 60_000,
      };
      if (source !== "embedded") {
        supervisorSpawnMock.mockReset();
        options.runPrimary = async (candidate) => {
          expect(candidate.route).toEqual({ kind: "cli", backend: "claude-cli" });
          attempts.push([primaryProvider, "mock-1"]);
          const context = buildPreparedCliRunContext({
            provider: "claude-cli",
            model: "mock-1",
            runId: "run:cross-candidate-work",
            sessionKey: "agent:test:cross-candidate-work",
            workspaceDir: workspace.workspaceDir,
            timeoutMs: 60_000,
          });
          const common = buildCommonCommandRunParams(
            makeRunAgentAttemptParams({
              ...workspace,
              cfg,
              providerOverride: primaryProvider,
              modelOverride: "mock-1",
              runId: context.params.runId,
              sessionKey: context.params.sessionKey!,
              sessionEntry: { sessionId: context.params.sessionId, updatedAt: 1 },
              observeMeteredPhase: candidate.observeMeteredPhase,
            }),
            { disableTools: false, bootstrapPromptWarningSignaturesSeen: [] },
          );
          context.params.onExecutionPhase = (info) => {
            cliPhases.push(info.phase);
            common.onExecutionPhase(info);
          };
          supervisorSpawnMock.mockImplementationOnce(async (input) => {
            if (input.mode === "child") {
              input.onInputSubmitted?.();
            }
            return createManagedRun({
              ...createSuccessfulProcessExit(),
              exitCode: 1,
              stderr: "429 rate limit exceeded",
              stdout: priorWork
                ? JSON.stringify({
                    type: "stream_event",
                    event: {
                      type: "content_block_delta",
                      index: 0,
                      delta:
                        source === "cli-thinking"
                          ? { type: "thinking_delta", thinking: "Checking the request." }
                          : source === "cli-thinking-tokens"
                            ? { type: "thinking_delta", thinking: "", estimated_tokens: 1 }
                            : { type: "text_delta", text: "Checking the request." },
                    },
                  }) + "\n"
                : "",
            });
          });
          return runPreparedCliAgent(context);
        };
      }
      runEmbeddedAttemptMock.mockImplementation(async ({ provider, modelId }) => {
        attempts.push([provider, modelId]);
        const primary = provider === primaryProvider;
        const backup = modelId === "mock-2";
        if (backup) {
          backupRequests += 1;
        }
        const failed = primary || (backup && backupRequests < 4);
        const text = backup ? "Backup recovered" : "Last fallback answered";
        return makeEmbeddedRunnerAttempt({
          ...(primary ? { providerRetryMaxRetries: 0 } : {}),
          toolMetas: primary && priorWork ? [{ toolName: "read", replaySafe: true }] : [],
          lastAssistant: buildEmbeddedRunnerAssistant({
            provider,
            model: modelId,
            stopReason: failed ? "error" : "stop",
            content: failed ? [] : [{ type: "text", text }],
            ...(primary
              ? { errorMessage: "503 service unavailable" }
              : failed
                ? {
                    errorMessage: "Connection error.",
                    errorCode: "ECONNREFUSED",
                    diagnostics: [
                      {
                        type: "provider_transport_failure",
                        timestamp: Date.now(),
                        error: { message: "connect ECONNREFUSED" },
                        details: { eventsEmitted: false, phase: "before_message_stream_start" },
                      },
                    ],
                  }
                : {}),
          }),
          assistantTexts: failed ? [] : [text],
        });
      });
      const first = await runEntryGuard(workspace, "cross-candidate-work", options);
      expect(attempts).toEqual([
        [primaryProvider, "mock-1"],
        ["groq", "mock-2"],
        ["groq", "mock-2"],
        ["groq", "mock-2"],
        ["groq", "mock-2"],
      ]);
      expect(first.result.payloads?.[0]?.text).toBe("Backup recovered");
      if (source !== "embedded") {
        expect(cliPhases).toContain("model_call_started");
        expect(cliPhases).toContain("assistant_output_started");
        expect(supervisorSpawnMock).toHaveBeenCalledOnce();
      }
      priorWork = false;
      backupRequests = 0;
      runEmbeddedAttemptMock.mockClear();
      attempts.length = 0;
      cliPhases.length = 0;
      const next = await runEntryGuard(workspace, "cross-candidate-work", options);
      if (source !== "embedded") {
        expect(cliPhases).toContain("model_call_started");
        expect(cliPhases).not.toContain("assistant_output_started");
        expect(supervisorSpawnMock).toHaveBeenCalledTimes(2);
      }
      expect(attempts).toEqual([
        [primaryProvider, "mock-1"],
        ["groq", "mock-2"],
        ["groq", "mock-2"],
        ["groq", "mock-2"],
        ["groq", "mock-3"],
      ]);
      expect(next.result.payloads?.[0]?.text).toBe("Last fallback answered");
    });
  },
);

const { mockPrimaryFailureThenFallbackSuccess, mockPrimaryErrorThenFallbackSuccess } =
  createModelFallbackAttemptMocks(runEmbeddedAttemptMock);
async function runEntryGuard(
  workspace: { agentDir: string; workspaceDir: string },
  name: string,
  options: Parameters<typeof runEmbeddedEntryFallback>[2] = {},
) {
  const work = new AsyncWorkScope();
  try {
    return await work.run(() => runEmbeddedEntryFallback(workspace, name, options));
  } finally {
    await work.drain();
  }
}
it("does not rotate credentials or run a second model after a confirmed deployment denial", async () => {
  await withModelFallbackWorkspace(async (workspace) => {
    await writeFallbackMultiProfileAuthStore(workspace.agentDir);
    const denial = new AgentHarnessModelRequestPolicyError();
    mockPrimaryFailureThenFallbackSuccess(() =>
      makeEmbeddedRunnerAttempt({ terminal: { kind: "failed", source: "prompt", error: denial } }),
    );
    await expect(runEntryGuard(workspace, "request-policy-denial")).rejects.toBe(denial);
    expect(runEmbeddedAttemptMock).toHaveBeenCalledOnce();
    const stats = await readFallbackUsageStats(workspace.agentDir);
    expect(stats["openai:p1"]?.cooldownUntil).toBeUndefined();
    expect(stats["openai:p1"]?.failureCounts).toBeUndefined();
  });
});
it("preserves attempt timeout fallback eligibility after committed tool effects", async () => {
  await withModelFallbackWorkspace(async (workspace) => {
    await writeFallbackMultiProfileAuthStore(workspace.agentDir);
    mockPrimaryFailureThenFallbackSuccess(() =>
      makeEmbeddedRunnerAttempt({
        terminal: { kind: "timeout", phase: "prompt", source: "run_budget", aborted: true },
        lastAssistant: buildEmbeddedRunnerAssistant({ stopReason: "aborted" }),
        toolMetas: [{ toolName: "write", replaySafe: false }],
      }),
    );
    await runEntryGuard(workspace, "attempt-timeout");
    expect(runEmbeddedAttemptMock).toHaveBeenCalledOnce();
    expect(runEmbeddedAttemptMock.mock.calls[0]?.[0].provider).toBe("openai");
  });
});
it("does not replay thrown transcript turn assertions through retries or model fallback", async () => {
  await withModelFallbackWorkspace(async (workspace) => {
    await writeFallbackMultiProfileAuthStore(workspace.agentDir);
    const message =
      'Transcript idempotency key "channel-user:v1:conflicting-input" conflicts with the admitted message.';
    runEmbeddedAttemptMock.mockRejectedValue(new Error(message));
    const result = await runEntryGuard(workspace, "transcript-assertion", {
      runId: "announce:requester-settle:test:transcript-assertion",
      fallbacksOverride: ["groq/mock-2", "groq/mock-3"],
    }).catch((error: unknown) => error);
    expect(runEmbeddedAttemptMock).toHaveBeenCalledOnce();
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({ message });
    expect(fallbackMocks.suspendSessionMock).not.toHaveBeenCalled();
  });
});
it("keeps a pinned model on its rate-limit surface instead of escalating to fallback", async () => {
  await withModelFallbackWorkspace(async (workspace) => {
    await writeFallbackMultiProfileAuthStore(workspace.agentDir);
    mockPrimaryErrorThenFallbackSuccess(RATE_LIMIT_ERROR_MESSAGE);
    const steps: ModelFallbackStepFields[] = [];
    await expect(
      runEntryGuard(workspace, "user-model-override-rate-limit", {
        fallbacksOverride: [],
        modelFallbackAvailability: { kind: "disabled_by_model_override" },
        onFallbackStep: (step) => steps.push(step),
      }),
    ).rejects.toMatchObject({
      name: "FailoverError",
      reason: "rate_limit",
      provider: "openai",
      model: "mock-1",
      rateLimitRetriesExhausted: 3,
      suspend: true,
    });
    expect(runEmbeddedAttemptMock.mock.calls.length).toBeGreaterThan(2);
    expect(
      runEmbeddedAttemptMock.mock.calls.every(([attempt]) => attempt.provider === "openai"),
    ).toBe(true);
    expect(steps.map((step) => step.fallbackStepFinalOutcome)).toEqual(["chain_exhausted"]);
    expect(steps[0]?.fallbackStepToModel).toBeUndefined();
  });
});
