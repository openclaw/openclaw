import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { OpenClawSchema } from "../../config/zod-schema.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { setUserProfileAuthLink } from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { prepareAgentCommandExecutionIdentity } from "../agent-command-execution-identity.js";
import { resolveSessionAuthSelection } from "../auth-profiles/session-override.js";
import { closeAuthProfileReadPool } from "../auth-profiles/sqlite.js";
import * as candidateRoutes from "../embedded-agent-runner/run-entry-runtime.js";
import { createRetryController } from "../embedded-agent-runner/run/failover-retry-controller.test-support.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent.js";
import { FailoverError } from "../failover/error.js";
import * as harnessRuntime from "../harness/runtime-plugin.js";
import { buildConfiguredModelCatalog } from "../model-selection-shared.js";
import {
  makeRunAgentAttemptParams,
  makeSessionEntry,
  saveTestAuthProfiles,
} from "./attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "./attempt-execution.js";
import { resolveEmbeddedModelSelection } from "./model-selection.js";
import { runEmbeddedAgentAttempt } from "./run-embedded-attempt.js";
import type { RunEmbeddedAgentAttemptParams } from "./run-embedded-attempt.types.js";

const runEmbeddedAgent = vi.hoisted(() => vi.fn());
vi.mock(import("../embedded-agent.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runEmbeddedAgent,
}));

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "command-fallback-account-"));
  runEmbeddedAgent
    .mockReset()
    .mockResolvedValue({ meta: { durationMs: 1 } } satisfies EmbeddedAgentRunResult);
});
afterEach(async () => {
  closeAuthProfileReadPool({ kind: "root", rootPath: root });
  await cleanupSessionStateForTest({ stateDir: root });
  await fs.rm(root, { recursive: true, force: true });
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { origin: "command-origin", source: "user", expected: "command-backup:named" },
  { origin: "command-backup", source: "user", expected: "command-backup:selected" },
  { origin: "command-backup", source: "auto", expected: "command-backup:named" },
] as const)(
  "dispatches a named fallback with a $source account from $origin without changing the session",
  async ({ origin, source, expected }) => {
    const provider = "command-backup";
    const selected = `${origin}:selected`;
    const named = `${provider}:named`;
    saveTestAuthProfiles(root, {
      [selected]: { type: "token", provider: origin, token: "synthetic-selected" },
      [named]: { type: "token", provider, token: "synthetic-named" },
    });
    const sessionEntry = makeSessionEntry("command-fallback", {
      providerOverride: origin,
      modelOverride: "primary",
      authProfileOverride: selected,
      authProfileOverrideSource: source,
    });
    const original = structuredClone(sessionEntry);
    const params = makeRunAgentAttemptParams({
      agentDir: root,
      workspaceDir: root,
      sessionKey: "agent:main:command-fallback",
      sessionEntry,
      providerOverride: provider,
      originalProvider: origin,
      authProfileProvider: origin,
      modelOverride: "backup",
      configuredAuthProfileId: named,
      isFallbackRetry: true,
      sessionHasHistory: true,
      cfg: {
        plugins: { enabled: false },
        agents: {
          defaults: { models: { [`${provider}/backup`]: { agentRuntime: { id: "openclaw" } } } },
        },
        models: {
          providers: {
            [provider]: {
              api: "openai-completions",
              baseUrl: "https://command-backup.invalid/v1",
              models: [],
            },
          },
        },
      },
    });
    setRuntimeConfigSnapshot(params.cfg);
    await runAgentAttempt(params);
    expect(runEmbeddedAgent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider,
        model: "backup",
        authProfileId: expected,
        authProfileIdSource: "user",
      }),
    );
    expect(sessionEntry).toEqual(original);
  },
);

it.each(["model-endpoint", "different-endpoint", "user-link", "manual"] as const)(
  "preserves command entry account selection for %s",
  async (scenario) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "command-account-entry-" },
      async (state) => {
        const primary = "account-primary";
        const alias = scenario === "model-endpoint" || scenario === "different-endpoint";
        const backup = alias ? "account-routed" : primary;
        const endpoint = "https://accounts.example.test/v1";
        const modelEndpoint =
          scenario === "different-endpoint" ? "https://unrelated.example.test/v1" : endpoint;
        const selected = `${primary}:selected`;
        const named = `${backup}:named`;
        const definition = (id: string) => ({
          id,
          name: id,
          reasoning: false,
          input: ["text" as const],
          contextWindow: 16000,
          maxTokens: 1000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        });
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { workspace: state.workspaceDir } },
            defaults: {
              model: { primary: `${primary}/primary`, fallbacks: [`${backup}/backup@${named}`] },
              models: {
                [`${primary}/primary`]: { agentRuntime: { id: "openclaw" } },
                [`${backup}/backup`]: { agentRuntime: { id: "openclaw" } },
              },
              thinkingDefault: "off",
            },
          },
          models: {
            providers: {
              [primary]: {
                api: "openai-completions",
                auth: "api-key",
                baseUrl: endpoint,
                models: [definition("primary"), definition("backup")],
              },
              ...(alias
                ? {
                    [backup]: {
                      api: "openai-completions" as const,
                      auth: "api-key" as const,
                      baseUrl: "https://default.example.test/v1",
                      models: [{ ...definition("backup"), baseUrl: modelEndpoint }],
                    },
                  }
                : {}),
            },
          },
        };
        expect(OpenClawSchema.safeParse(cfg).success).toBe(true);
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [selected]: { type: "api_key", provider: primary, key: "synthetic-selected" },
            [named]: alias
              ? {
                  type: "api_key",
                  provider: scenario === "different-endpoint" ? backup : primary,
                  key: "synthetic-named",
                }
              : {
                  type: "token",
                  provider: primary,
                  token: "synthetic-expired",
                  expires: Date.now() - 60_000,
                },
          },
        });
        const metadataSnapshot = createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "account-endpoint-fixture",
              providers: [primary, backup],
              providerAuthAliases: {
                "account-routed": { provider: primary, baseUrls: [endpoint] },
              },
            },
          ],
        });
        vi.spyOn(harnessRuntime, "ensureSelectedAgentHarnessPlugin").mockResolvedValue(undefined);
        const route = vi.spyOn(candidateRoutes, "resolveRunEntryCandidateRoute");
        vi.stubEnv("OPENCLAW_TRAJECTORY", "0");
        await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry: createEmptyPluginRegistry() },
          async () => {
            const entry = makeSessionEntry("command-account-entry", {
              providerOverride: primary,
              modelOverride: "primary",
              modelOverrideSource: "auto",
              modelOverrideFallbackOriginProvider: primary,
              modelOverrideFallbackOriginModel: "primary",
              ...(scenario === "user-link"
                ? {}
                : { authProfileOverride: selected, authProfileOverrideSource: "user" as const }),
            });
            const sessionKey = "agent:main:account-entry";
            const sessionStore = { [sessionKey]: entry };
            const storePath = path.join(state.sessionsDir(), "sessions.json");
            if (scenario === "user-link") {
              const owner = ensureProfileForEmail("account-owner@example.test");
              setUserProfileAuthLink({
                profileId: owner.id,
                provider: primary,
                authProfileId: selected,
              });
              const linked = await resolveSessionAuthSelection({
                cfg,
                agentId: "main",
                agentDir: state.agentDir(),
                provider: primary,
                modelId: "primary",
                sessionEntry: entry,
                sessionStore,
                sessionKey,
                storePath,
                requesterProfileId: owner.id,
                isNewSession: true,
              });
              expect(linked).toMatchObject({ profileId: selected, source: "user" });
              expect(entry.authProfileOverrideSource).toBe("user-link");
            }
            const originalPin = {
              id: entry.authProfileOverride,
              source: entry.authProfileOverrideSource,
            };
            const opts = {
              message: "Finish using my selected account",
              suppressPromptPersistence: true,
            };
            const prepared: RunEmbeddedAgentAttemptParams["prepared"] = {
              opts,
              cfg,
              body: opts.message,
              transcriptBody: opts.message,
              configuredThinkingCatalog: buildConfiguredModelCatalog({
                cfg,
                manifestPlugins: metadataSnapshot,
              }),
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
              sessionStore,
              storePath,
              isNewSession: false,
              previousSessionId: undefined,
              persistedThinking: undefined,
              persistedVerbose: undefined,
              sessionAgentId: "main",
              outboundSession: undefined,
              workspaceDir: state.workspaceDir,
              cwd: undefined,
              agentDir: state.agentDir(),
              runId: entry.sessionId,
              pluginsEnabled: true,
              manifestMetadataSnapshot: metadataSnapshot,
              modelManifestContext: { manifestPlugins: metadataSnapshot },
              isSubagentLane: false,
              acpManager: getAcpSessionManager(),
              acpResolution: null,
              runLease: undefined,
              releaseParticipation: undefined,
            };
            const modelSelection = await resolveEmbeddedModelSelection({
              ...prepared,
              suppressVisibleSessionEffects: false,
              runContext: {},
            });
            expect(modelSelection.sessionEntryForAttempt?.authProfileOverride).toBe(selected);
            const lifecycleGeneration = getAgentEventLifecycleGeneration();
            const admission = prepareAgentCommandExecutionIdentity({
              opts,
              prepared,
              lifecycleGeneration,
              ingress: { kind: "system", boundary: "command-account-entry-test", state: "present" },
            });
            const visits: string[] = [];
            runEmbeddedAgent.mockImplementation(
              async (
                attempt: Parameters<(typeof import("../embedded-agent.js"))["runEmbeddedAgent"]>[0],
              ) => {
                assert(attempt.provider);
                assert(attempt.model);
                let text = "backup reply";
                if (attempt.model === "primary") {
                  if (alias) {
                    visits.push("primary");
                    throw new FailoverError("Primary model unavailable", {
                      reason: "model_not_found",
                      provider: primary,
                      model: "primary",
                      status: 404,
                    });
                  }
                  let index = 0;
                  const controller = createRetryController({
                    fallbackConfigured: true,
                    runParams: { isFinalFallbackAttempt: attempt.isFinalFallbackAttempt },
                    runtime: { advanceAttemptAuthProfile: async () => ++index < 3 },
                  });
                  const context = {
                    failoverProvider: primary,
                    failoverModel: "primary",
                    logFallbackDecision: () => {},
                  };
                  visits.push("primary A");
                  await controller.advanceAuthProfile("rate_limit", context);
                  visits.push("primary B");
                  await controller.advanceAuthProfile("rate_limit", context);
                  visits.push("primary C");
                  text = "primary recovery reply";
                } else {
                  visits.push("backup");
                }
                return {
                  payloads: [{ text }],
                  meta: {
                    durationMs: 1,
                    finalAssistantVisibleText: text,
                    agentMeta: {
                      sessionId: entry.sessionId,
                      provider: attempt.provider,
                      model: attempt.model,
                    },
                  },
                } satisfies EmbeddedAgentRunResult;
              },
            );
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
                modelSelection,
              });
              await result.deferredLifecycle.complete();
              expect(result.result.payloads).toEqual([{ text: "backup reply" }]);
              expect(visits).toEqual(
                alias ? ["primary", "backup"] : ["primary A", "primary B", "backup"],
              );
              const expected = scenario === "different-endpoint" ? named : selected;
              const routed = route.mock.calls.some(
                ([candidate]) =>
                  candidate.provider === backup &&
                  candidate.model === "backup" &&
                  candidate.authProfileId === expected,
              );
              expect.soft(routed).toBe(true);
              const dispatched = runEmbeddedAgent.mock.lastCall?.[0];
              expect({
                provider: dispatched?.provider,
                model: dispatched?.model,
                authProfileId: dispatched?.authProfileId,
                authProfileIdSource: dispatched?.authProfileIdSource,
              }).toEqual({
                provider: backup,
                model: "backup",
                authProfileId: expected,
                authProfileIdSource: "user",
              });
              expect({
                id: entry.authProfileOverride,
                source: entry.authProfileOverrideSource,
              }).toEqual(originalPin);
            } finally {
              await admission.finish();
            }
          },
        );
      },
    );
  },
);
