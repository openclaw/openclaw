import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createProviderRateLimitRequest } from "../../llm/provider-rate-limit.js";
import { installSessionPlacementAdmissionProvider } from "../session-placement-admission.js";
import { buildEmbeddedRunnerAssistant } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { runEmbeddedAgentEntry, setupRunEntryTestState } from "./run-entry.test-harness.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";
import type { RunEntryCandidateOptions } from "./run-entry.types.js";

const auth = vi.hoisted(() => ({
  hasStore: vi.fn(async () => true),
  loadStore: vi.fn(async () => ({ version: 1, profiles: {} })),
}));

vi.mock("../auth-profiles/source-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/source-check.js")>()),
  hasAnyAuthProfileStoreSourceAsync: auth.hasStore,
}));

vi.mock("../auth-profiles.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles.runtime.js")>()),
  ensureAuthProfileStoreAsync: auth.loadStore,
}));

const state = setupRunEntryTestState();
const actualFallback = await vi.importActual<typeof import("../model-fallback-runner.js")>(
  "../model-fallback-runner.js",
);
const primary = "unloaded-auth-primary";
const backup = "unloaded-auth-backup";

beforeEach(() => {
  state.runWithModelFallback.mockImplementation(actualFallback.runWithModelFallback);
  auth.hasStore.mockClear();
  auth.loadStore.mockClear();
});
afterEach(clearRuntimeConfigSnapshot);

function config(label: string, directBackup = false): OpenClawConfig {
  return {
    plugins: { enabled: false },
    ...(!directBackup ? { auth: { order: { [backup]: [`${backup}:saved`] } } } : {}),
    agents: {
      defaults: {
        model: { primary: `${primary}/primary`, fallbacks: [`${backup}/backup`] },
      },
    },
    models: {
      providers: Object.fromEntries(
        [
          { provider: primary, model: "primary", key: "synthetic-primary-key" },
          {
            provider: backup,
            model: "backup",
            key: directBackup ? "synthetic-backup-key" : undefined,
          },
        ].map(({ provider, model, key }) => [
          provider,
          {
            api: "openai-completions",
            baseUrl: `https://${label}-${provider}.invalid/v1`,
            ...(key ? { apiKey: key } : { auth: "api-key" }),
            models: [
              {
                id: model,
                name: model,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16000,
                maxTokens: 1000,
              },
            ],
          },
        ]),
      ),
    },
  };
}

async function runEntry(cfg: OpenClawConfig, worker: boolean) {
  setRuntimeConfigSnapshot(cfg);
  onTestFinished(
    installSessionPlacementAdmissionProvider({
      assertCompactionSuccessorAllowed: () => {},
      resolveRuntimeOverride: async () => "openclaw",
      usesWorkerInference: async () => worker,
      executeLocalTurn: async <T>(_claim: unknown, run: () => Promise<T>) => run(),
      executeTurn: vi.fn(),
    }),
  );
  const runCandidate = vi.fn(
    async (provider: string, model: string, _options: RunEntryCandidateOptions) =>
      makeResult({ provider, model }),
  );
  const result = await runEmbeddedAgentEntry({
    selection: { cfg, provider: primary, model: "primary", manifestPlugins: [] },
    identity: {
      runId: "unloaded-auth-run",
      agentId: "main",
      sessionId: "session-1",
      sessionKey: "agent:main:unloaded-auth",
    },
    harness: createDirectHarness(),
    behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
    sessionOverride: { kind: "preserve" },
    runCandidate,
  });
  return { result, runCandidate };
}

it.each([true, false])(
  "distinguishes unloaded ordered worker credentials from a loaded empty store (worker=%s)",
  async (worker) => {
    const { result, runCandidate } = await runEntry(config(worker ? "unknown" : "empty"), worker);
    expect(result).toMatchObject({ outcome: "completed", provider: primary });
    expect(runCandidate).toHaveBeenCalledExactlyOnceWith(
      primary,
      "primary",
      expect.objectContaining({ isFinalFallbackAttempt: !worker }),
    );
    expect(auth.loadStore).toHaveBeenCalledTimes(worker ? 0 : 1);
    expect(state.runWithModelFallback).toHaveBeenCalledWith(
      expect.objectContaining({ skipAuthProfileRuntime: worker }),
    );
  },
);

it("keeps direct-key rate-limit observations when worker auth is not loaded", async () => {
  const cfg = config("direct", true);
  createProviderRateLimitRequest(
    { provider: primary, id: "primary", baseUrl: cfg.models!.providers![primary]!.baseUrl },
    { apiKey: "synthetic-primary-key" },
  ).observe?.(
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "429 Too Many Requests; Retry-After: 120 seconds",
    }),
  );
  const { result, runCandidate } = await runEntry(cfg, true);
  expect(result).toMatchObject({ outcome: "completed", provider: backup, model: "backup" });
  expect(runCandidate).toHaveBeenCalledExactlyOnceWith(backup, "backup", expect.anything());
  expect(auth.loadStore).not.toHaveBeenCalled();
});
