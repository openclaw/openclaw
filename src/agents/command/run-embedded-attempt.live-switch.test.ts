import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  createProviderRateLimitRequest,
  getProviderRateLimitState,
} from "../../llm/provider-rate-limit.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { prepareAgentCommandExecutionIdentity } from "../agent-command-execution-identity.js";
import { setupRunEntryTestState } from "../embedded-agent-runner/run-entry.test-harness.js";
import { makeResult } from "../embedded-agent-runner/run-entry.test-support.js";
import { FailoverError } from "../failover/error.js";
import { LiveSessionModelSwitchError } from "../live-model-switch-error.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { buildEmbeddedRunnerAssistant } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";
import { runEmbeddedAgentAttempt } from "./run-embedded-attempt.js";
import type { RunEmbeddedAgentAttemptParams } from "./run-embedded-attempt.types.js";

const runAgentAttempt = vi.hoisted(() =>
  vi.fn<(params: AgentAttemptParams) => Promise<ReturnType<typeof makeResult>>>(),
);
vi.mock("./runtime-loaders.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-loaders.js")>()),
  loadAttemptExecutionRuntime: async () => ({
    runAgentAttempt,
    sessionTranscriptHasContent: async () => false,
  }),
}));

const state = setupRunEntryTestState();
const dirs = useSessionStoreTempDirs(afterAll, "command-live-fallback-");
beforeEach(async () => {
  setRuntimeConfigSnapshot({});
  vi.stubEnv("OPENCLAW_TRAJECTORY", "0");
  runAgentAttempt.mockReset();
  const actual = await vi.importActual<typeof import("../model-fallback-runner.js")>(
    "../model-fallback-runner.js",
  );
  state.runWithModelFallback.mockImplementation(actual.runWithModelFallback);
  state.selectAgentHarness.mockReturnValue({ id: "openclaw", contextEngineHostCapabilities: [] });
});
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

it.each([
  {
    name: "strict nondefault",
    target: "b",
    switchAt: "a",
    child: ["b", "c"],
    backups: ["e"],
    expected: ["a", "b"],
    succeeds: false,
  },
  {
    name: "restored configured primary",
    target: "d",
    switchAt: "a",
    child: ["d", "c"],
    backups: ["e"],
    expected: ["a", "d", "e"],
    succeeds: true,
  },
  {
    name: "restored primary without replaying spent candidates",
    target: "d",
    switchAt: "x",
    child: ["x", "d", "c"],
    backups: ["a", "x", "e"],
    expected: ["a", "x", "d", "e"],
    succeeds: true,
  },
  {
    name: "restored primary with an unvisited earlier backup",
    target: "d",
    switchAt: "a",
    child: ["x", "d", "c"],
    backups: ["x", "e"],
    expected: ["a", "d", "x", "e"],
    succeeds: true,
  },
  {
    name: "shared token delay",
    target: "d",
    switchAt: "a",
    child: ["d", "c"],
    backups: ["x", "e"],
    expected: ["a", "d", "e"],
    succeeds: true,
    sharedTokenDelay: true,
  },
])(
  "recomputes command backups for a $name live switch",
  async ({ target, switchAt, child, backups, expected, succeeds, sharedTokenDelay }) => {
    const root = dirs.make();
    const provider = sharedTokenDelay ? "switch-rate-limit-fixture" : "switch-fixture";
    const baseUrl = "https://switch.example.test/v1";
    const apiKey = "synthetic-switch-account";
    const ref = (model: string) => `${provider}/${model}`;
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      ...(sharedTokenDelay
        ? {
            models: {
              providers: {
                [provider]: {
                  api: "openai-responses" as const,
                  auth: "api-key" as const,
                  apiKey,
                  baseUrl,
                  models: ["a", "c", "d", "e", "x"].map((id) => ({
                    id,
                    name: id,
                    reasoning: false,
                    input: ["text" as const],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 16000,
                    maxTokens: 1000,
                  })),
                },
              },
            },
          }
        : {}),
      agents: {
        defaults: {
          model: { primary: ref("d"), fallbacks: backups.map(ref) },
          subagents: { model: { fallbacks: child.map(ref) } },
          models: Object.fromEntries(
            ["a", "b", "c", "d", "e", "x"].map((model) => [
              ref(model),
              { agentRuntime: { id: "openclaw" } },
            ]),
          ),
          thinkingDefault: "off",
        },
      },
    };
    const sessionKey = "agent:main:subagent:selection-policy";
    const entry: SessionEntry = {
      sessionId: path.basename(root),
      updatedAt: 1,
      spawnDepth: 1,
      providerOverride: provider,
      modelOverride: "a",
      modelOverrideSource: "user",
      modelOverrideFallbackOriginProvider: provider,
      modelOverrideFallbackOriginModel: "a",
    };
    const opts = { message: "finish the child task", suppressPromptPersistence: true };
    const prepared: RunEmbeddedAgentAttemptParams["prepared"] = {
      opts,
      cfg,
      body: opts.message,
      transcriptBody: opts.message,
      configuredThinkingCatalog: [],
      normalizedSpawned: {},
      agentCfg: undefined,
      thinkOverride: undefined,
      thinkOnce: undefined,
      verboseOverride: undefined,
      timeoutMs: 10_000,
      runTimeoutOverrideMs: undefined,
      sessionId: entry.sessionId,
      sessionKey,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      storePath: path.join(root, "sessions.json"),
      isNewSession: false,
      previousSessionId: undefined,
      persistedThinking: undefined,
      persistedVerbose: undefined,
      sessionAgentId: "main",
      outboundSession: undefined,
      workspaceDir: root,
      cwd: undefined,
      agentDir: path.join(root, "agent"),
      runId: entry.sessionId,
      pluginsEnabled: false,
      manifestMetadataSnapshot: undefined,
      modelManifestContext: { manifestPlugins: [] },
      isSubagentLane: true,
      acpManager: getAcpSessionManager(),
      acpResolution: null,
      runLease: undefined,
      releaseParticipation: undefined,
    };
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const admission = prepareAgentCommandExecutionIdentity({
      opts,
      prepared,
      lifecycleGeneration,
      ingress: { kind: "system", boundary: "live-switch-policy-test", state: "present" },
    });
    if (sharedTokenDelay) {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    }
    const visits: string[] = [];
    const observations: AgentAttemptParams[] = [];
    runAgentAttempt.mockImplementation(async (attempt) => {
      visits.push(attempt.modelOverride);
      observations.push(attempt);
      await attempt.onAgentEvent({ stream: "lifecycle", data: { phase: "start" } });
      if (attempt.modelOverride === switchAt) {
        if (sharedTokenDelay) {
          for (const model of [target, "x"]) {
            const requestModel = { id: model, provider, baseUrl };
            createProviderRateLimitRequest(requestModel, { apiKey }).observe?.(
              buildEmbeddedRunnerAssistant({
                provider,
                model,
                stopReason: "error",
                retryAfterMs: 120_000,
                errorMessage: `429 Rate limit reached for ${model} in organization org-switch-test on tokens per min (TPM). Please try again in 120s.`,
              }),
            );
            expect(getProviderRateLimitState(requestModel, { apiKey })?.retryAt).toBeGreaterThan(
              Date.now(),
            );
          }
        }
        throw new LiveSessionModelSwitchError({ provider, model: target });
      }
      if (attempt.modelOverride === "e" || attempt.modelOverride === "c") {
        return makeResult({ provider, model: attempt.modelOverride });
      }
      throw new FailoverError("model not found", {
        reason: "model_not_found",
        provider,
        model: attempt.modelOverride,
      });
    });
    try {
      const result = await runEmbeddedAgentAttempt({
        preparedRunAdmission: admission,
        prepared,
        opts,
        sessionEntry: entry,
        lifecycleGeneration,
        onLifecycleGenerationChanged: () => {},
        suppressVisibleSessionEffects: false,
        preserveUserFacingSessionModelState: false,
        trackInternalModelRunTarget: () => {},
        embeddedSessionState: {
          sessionEntry: entry,
          requestedThinkLevel: "off",
          resolvedVerboseLevel: undefined,
          skillsSnapshot: { prompt: "", skills: [] },
          runContext: {},
        },
        modelSelection: {
          sessionEntry: entry,
          provider,
          model: "a",
          requestedRouteResolution: "resolved",
          defaultProvider: provider,
          defaultModel: "d",
          configuredDefaultAuthProfileId: undefined,
          providerForAuthProfileValidation: provider,
          hasExplicitRunOverride: false,
          storedProviderOverride: provider,
          storedModelOverride: "a",
          storedModelOverrideSource: "user",
          hasStoredAutoFallbackProvenance: true,
          autoFallbackPrimaryProbe: undefined,
          sessionEntryForAttempt: entry,
          thinkingCatalog: [],
          immutableThinkLevel: "off",
          effectiveTurnThinkLevel: "off",
          preparedModelProfile: prepareCandidateModelProfile({
            config: cfg,
            provider,
            modelId: "a",
            runtime: "openclaw",
          }),
          sessionFile: path.join(root, "session.jsonl"),
        },
      })
        .then(async (value) => {
          await value.deferredLifecycle.complete();
          return value;
        })
        .catch((error: unknown) => error);
      if (sharedTokenDelay) {
        expect.soft(result).toMatchObject({
          result: {
            meta: {
              agentMeta: {
                fallbackAttempts: [
                  {
                    provider,
                    model: "x",
                    reason: "rate_limit",
                    code: MODEL_FALLBACK_SKIPPED_CODE,
                    error: `Shared model token rate limit; trying ${provider}/e first`,
                  },
                  { model: "d", reason: "model_not_found" },
                ],
              },
            },
          },
        });
      }
      expect(visits).toEqual(expected);
      expect(state.runWithModelFallback).toHaveBeenCalledOnce();
      expect(observations.every((attempt) => attempt.preparedRunAdmission === admission)).toBe(
        true,
      );
      const selectedAttempt = observations.find((attempt) => attempt.modelOverride === target);
      expect(selectedAttempt?.isFinalFallbackAttempt).toBe(!succeeds);
      expect(selectedAttempt?.modelFallbackAvailability).toMatchObject(
        succeeds
          ? { kind: "active", models: backups.map(ref) }
          : { kind: "disabled_by_model_override" },
      );
      if (succeeds) {
        expect(result).toMatchObject({ fallbackModel: "e" });
        if (switchAt === "x") {
          expect(result).toMatchObject({
            result: {
              meta: {
                agentMeta: {
                  fallbackAttempts: [
                    { model: "a", reason: "model_not_found" },
                    { model: "d", reason: "model_not_found" },
                  ],
                },
              },
            },
          });
        }
      } else {
        expect(result).toBeInstanceOf(Error);
        expect(result).toMatchObject({ reason: "model_not_found" });
      }
    } finally {
      await admission.finish();
      if (sharedTokenDelay) {
        await vi.advanceTimersByTimeAsync(180_001);
        vi.useRealTimers();
      }
    }
  },
);
