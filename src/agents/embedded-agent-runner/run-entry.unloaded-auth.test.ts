import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createProviderRateLimitRequest } from "../../llm/provider-rate-limit.js";
import { model as modelDefinition } from "../model-catalog-fixtures.test-support.js";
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
  auth.hasStore.mockReset().mockResolvedValue(true);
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
            models: [modelDefinition(model, model, { contextWindow: 16000, maxTokens: 1000 })],
          },
        ]),
      ),
    },
  };
}

async function runEntry(cfg: OpenClawConfig) {
  setRuntimeConfigSnapshot(cfg);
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

it.each([false, true])(
  "distinguishes unloaded ordered credentials from a loaded empty store (hasStore=%s)",
  async (hasStore) => {
    auth.hasStore.mockResolvedValue(hasStore);
    const { result, runCandidate } = await runEntry(config(hasStore ? "empty" : "unknown"));
    expect(result).toMatchObject({ outcome: "completed", provider: primary });
    expect(runCandidate).toHaveBeenCalledExactlyOnceWith(
      primary,
      "primary",
      expect.objectContaining({ isFinalFallbackAttempt: hasStore }),
    );
    expect(auth.loadStore).toHaveBeenCalledTimes(hasStore ? 1 : 0);
  },
);

it("keeps direct-key rate-limit observations without an auth-profile store", async () => {
  auth.hasStore.mockResolvedValue(false);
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
  const { result, runCandidate } = await runEntry(cfg);
  expect(result).toMatchObject({ outcome: "completed", provider: backup, model: "backup" });
  expect(runCandidate).toHaveBeenCalledExactlyOnceWith(backup, "backup", expect.anything());
  expect(auth.loadStore).not.toHaveBeenCalled();
});
