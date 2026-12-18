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
import { ensureAuthProfileStoreAsync } from "../auth-profiles.runtime.js";
import { resolveSessionAuthSelection } from "../auth-profiles/session-override.js";
import { closeAuthProfileReadPool } from "../auth-profiles/sqlite.js";
import * as authStoreRuntime from "../auth-profiles/store-runtime.js";
import {
  createEmptyAgentDiscoveryStores,
  resolveModelAsync,
} from "../embedded-agent-runner/model.js";
import * as candidateRoutes from "../embedded-agent-runner/run-entry-runtime.js";
import { prepareEmbeddedRunAuthPlan } from "../embedded-agent-runner/run/auth-plan.js";
import { createRetryController } from "../embedded-agent-runner/run/failover-retry-controller.test-support.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent.js";
import { FailoverError } from "../failover/error.js";
import * as harnessRuntime from "../harness/runtime-plugin.js";
import type { AgentHarnessImplementation } from "../harness/types.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { buildConfiguredModelCatalog } from "../model-selection-shared.js";
import { prepareAgentRuntimeAuth } from "../runtime-plan/prepare-auth.js";
import { resolveCommandAuthProfileSelection } from "./attempt-auth-selection.js";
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

it.each([
  "model-endpoint",
  "different-endpoint",
  "user-link",
  "manual",
  "original-model-endpoint",
  "same-provider-endpoints",
  "embedded-auth-preparation",
  "forecast-model-endpoint",
] as const)("preserves command entry account selection for %s", async (scenario) => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "command-account-entry-" },
    async (state) => {
      const embeddedAuth =
        scenario === "original-model-endpoint" ||
        scenario === "same-provider-endpoints" ||
        scenario === "embedded-auth-preparation" ||
        scenario === "forecast-model-endpoint";
      const originalAlias =
        scenario === "original-model-endpoint" || scenario === "same-provider-endpoints";
      const forecastEndpoint = scenario === "forecast-model-endpoint";
      const primary = originalAlias ? "account-routed" : "account-primary";
      const alias =
        scenario === "model-endpoint" ||
        scenario === "different-endpoint" ||
        (embeddedAuth && !forecastEndpoint);
      const backup =
        scenario === "original-model-endpoint"
          ? "account-primary"
          : embeddedAuth
            ? "account-routed"
            : alias
              ? "account-routed"
              : primary;
      const endpoint = "https://accounts.example.test/v1";
      const modelEndpoint =
        scenario === "different-endpoint" ? "https://unrelated.example.test/v1" : endpoint;
      const selected = `${embeddedAuth ? "account-primary" : primary}:selected`;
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
      if (embeddedAuth) {
        cfg.models = {
          providers: {
            "account-primary": {
              api: "openai-completions",
              auth: "api-key",
              baseUrl: endpoint,
              models: [definition("primary"), definition("backup")],
            },
            "account-routed": {
              api: "openai-completions",
              auth: "api-key",
              baseUrl: forecastEndpoint ? endpoint : "https://direct.example.test/v1",
              models: [
                { ...definition("primary"), baseUrl: endpoint },
                {
                  ...definition("backup"),
                  baseUrl:
                    scenario === "embedded-auth-preparation"
                      ? endpoint
                      : "https://direct.example.test/v1",
                },
              ],
            },
          },
        };
        cfg.auth = {
          order: {
            "account-primary": [
              "account-primary:automatic",
              selected,
              ...(forecastEndpoint ? ["account-primary:third"] : []),
              ...(scenario === "original-model-endpoint" || scenario === "embedded-auth-preparation"
                ? [named]
                : []),
            ],
            "account-routed": [
              "account-routed:automatic",
              ...(scenario === "same-provider-endpoints" || forecastEndpoint ? [named] : []),
            ],
          },
        };
      }
      expect(OpenClawSchema.safeParse(cfg).success).toBe(true);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [selected]: {
            type: "api_key",
            provider: embeddedAuth ? "account-primary" : primary,
            key: "synthetic-selected",
          },
          ...(embeddedAuth
            ? {
                "account-primary:automatic": {
                  type: "api_key",
                  provider: "account-primary",
                  key: "synthetic-automatic-q",
                },
                "account-routed:automatic": {
                  type: "api_key",
                  provider: "account-routed",
                  key: "synthetic-automatic-p",
                },
              }
            : {}),
          ...(forecastEndpoint
            ? {
                "account-primary:third": {
                  type: "api_key",
                  provider: "account-primary",
                  key: "synthetic-third-primary",
                },
              }
            : {}),
          [named]: embeddedAuth
            ? {
                type: "api_key",
                provider:
                  scenario === "original-model-endpoint" || scenario === "embedded-auth-preparation"
                    ? "account-primary"
                    : "account-routed",
                key: "synthetic-named",
              }
            : alias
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
            providers: [...new Set([primary, backup, "account-primary", "account-routed"])],
            providerAuthAliases: {
              "account-routed": { provider: "account-primary", baseUrls: [endpoint] },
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
            ...(scenario === "user-link" || forecastEndpoint
              ? {}
              : { authProfileOverride: selected, authProfileOverrideSource: "user" as const }),
          });
          const sessionKey = "agent:main:account-entry";
          const sessionStore = { [sessionKey]: entry };
          const storePath = path.join(state.sessionsDir(), "sessions.json");
          if (scenario === "user-link" || forecastEndpoint) {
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
          const preparations: Array<{
            model: string;
            dispatchProfile: string | undefined;
            profiles: Array<string | undefined>;
          }> = [];
          runEmbeddedAgent.mockImplementation(
            async (
              attempt: Parameters<(typeof import("../embedded-agent.js"))["runEmbeddedAgent"]>[0],
            ) => {
              assert(attempt.provider);
              assert(attempt.model);
              let preparedProfileIds: string[] = [];
              if (embeddedAuth) {
                const stores = createEmptyAgentDiscoveryStores();
                const resolved = await resolveModelAsync(
                  attempt.provider,
                  attempt.model,
                  state.agentDir(),
                  attempt.config,
                  {
                    ...stores,
                    modelIdSource: "selected",
                    workspaceDir: state.workspaceDir,
                  },
                );
                const initialModel = resolved.model;
                assert(initialModel, resolved.error);
                let runtimeModel = initialModel;
                let harness: AgentHarnessImplementation = {
                  id: "openclaw",
                  label: "Auth preparation fixture",
                  supports: () => ({ supported: true }),
                  runAttempt: async () => {
                    throw new Error("No external model execution in auth preparation proof");
                  },
                };
                const auth = await prepareEmbeddedRunAuthPlan({
                  assertCurrent: () => attempt.abortSignal?.throwIfAborted(),
                  runParams: attempt,
                  provider: attempt.provider,
                  modelId: attempt.model,
                  model: initialModel,
                  agentDir: state.agentDir(),
                  workspaceDir: state.workspaceDir,
                  nativeModelOwned: false,
                  authStorage: resolved.authStorage,
                  modelRegistry: resolved.modelRegistry,
                  getAgentHarness: () => harness,
                  setAgentHarness: (next) => {
                    harness = next;
                  },
                  getRuntimeModel: () => runtimeModel,
                  getEffectiveModel: () => runtimeModel,
                  applyResolvedRuntimeModel: (next) => {
                    runtimeModel = next;
                  },
                  selectHarnessForPreparedAttempts: () => harness,
                });
                preparedProfileIds = auth.preparedAuthAttempts.flatMap((item) =>
                  item.kind === "profile" ? [item.profileId] : [],
                );
                preparations.push({
                  model: attempt.model,
                  dispatchProfile: attempt.authProfileId,
                  profiles: auth.preparedAuthAttempts.map((item) => item.profileId),
                });
              }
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
                if (forecastEndpoint) {
                  expect(preparedProfileIds).toEqual([
                    selected,
                    "account-primary:automatic",
                    "account-primary:third",
                  ]);
                }
                let index = 0;
                const controller = createRetryController({
                  fallbackConfigured: true,
                  runParams: { isFinalFallbackAttempt: attempt.isFinalFallbackAttempt },
                  runtime: {
                    advanceAttemptAuthProfile: async () =>
                      ++index < (forecastEndpoint ? preparedProfileIds.length : 3),
                  },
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
            const expected =
              scenario === "different-endpoint" ||
              scenario === "same-provider-endpoints" ||
              forecastEndpoint
                ? named
                : selected;
            if (embeddedAuth) {
              const backupPreparation = preparations.find((item) => item.model === "backup");
              expect.soft(backupPreparation?.profiles[0]).toBe(expected);
              expect
                .soft(backupPreparation?.profiles)
                .toContain(
                  `${scenario === "same-provider-endpoints" || forecastEndpoint ? "account-routed" : "account-primary"}:automatic`,
                );
            }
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
});

it("preserves an unloaded command account preference without loading credentials", () => {
  const load = vi.spyOn(authStoreRuntime, "ensureAuthProfileStoreAsync");
  const entry = makeSessionEntry("unloaded-account", {
    authProfileOverride: "account-primary:missing",
    authProfileOverrideSource: "user",
  });
  expect(
    resolveCommandAuthProfileSelection({
      sessionEntry: entry,
      providerOverride: "account-primary",
      modelOverride: "primary",
      authProfileProvider: "account-primary",
      configuredAuthProfileId: "account-primary:named",
      cfg: { plugins: { enabled: false } },
      metadataSnapshot: createPluginMetadataSnapshotFixture(),
    }),
  ).toEqual({ id: "account-primary:missing", source: "user" });
  expect(load).not.toHaveBeenCalled();
});

it.each([false, true])(
  "uses only the backup model's auth realm for cooldowns (backup cooled=%s)",
  async (cooled) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "fallback-endpoint-cooldown-" },
      async (state) => {
        const primary = "endpoint-primary";
        const backup = "arcee";
        const named = "arcee:named";
        const defaultEndpoint = "https://openrouter.ai/api/v1";
        const modelEndpoint = "https://direct.example.test/v1";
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
            },
          },
          models: {
            providers: {
              [primary]: {
                api: "openai-completions",
                auth: "api-key",
                apiKey: "synthetic-primary",
                baseUrl: "https://primary.example.test/v1",
                models: [definition("primary")],
              },
              [backup]: {
                api: "openai-completions",
                auth: "api-key",
                baseUrl: defaultEndpoint,
                models: [{ ...definition("backup"), baseUrl: modelEndpoint }],
              },
            },
          },
        };
        const parsed = OpenClawSchema.safeParse(cfg);
        expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const blocked = { cooldownReason: "auth" as const, cooldownUntil: Date.now() + 3_600_000 };
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "openrouter:one": {
              type: "api_key",
              provider: "openrouter",
              key: "synthetic-unrelated",
            },
            [named]: { type: "api_key", provider: backup, key: "synthetic-backup" },
          },
          usageStats: { "openrouter:one": blocked, ...(cooled ? { [named]: blocked } : {}) },
        });
        const metadataSnapshot = createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "arcee",
              providers: [backup],
              providerAuthAliases: {
                arcee: {
                  provider: "openrouter",
                  baseUrls: [defaultEndpoint, "https://openrouter.ai/v1"],
                },
              },
            },
          ],
        });
        const visits: string[] = [];
        await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry: createEmptyPluginRegistry() },
          async () => {
            const run = runWithModelFallback({
              cfg,
              provider: primary,
              model: "primary",
              agentDir: state.agentDir(),
              workspaceDir: state.workspaceDir,
              manifestPlugins: metadataSnapshot,
              run: async (provider, model, options) => {
                visits.push(`${provider}/${model}`);
                if (provider === primary) {
                  throw new FailoverError("Primary model unavailable", {
                    reason: "model_not_found",
                    provider,
                    model,
                    status: 404,
                  });
                }
                const resolved = await resolveModelAsync(provider, model, state.agentDir(), cfg, {
                  ...createEmptyAgentDiscoveryStores(),
                  modelIdSource: "selected",
                  workspaceDir: state.workspaceDir,
                });
                assert(resolved.model, resolved.error);
                expect(resolved.model.baseUrl).toBe(modelEndpoint);
                const prepared = prepareAgentRuntimeAuth({
                  provider,
                  modelId: model,
                  modelApi: resolved.model.api,
                  modelBaseUrl: resolved.model.baseUrl,
                  config: cfg,
                  agentDir: state.agentDir(),
                  workspaceDir: state.workspaceDir,
                  authProfileStore: await ensureAuthProfileStoreAsync(state.agentDir()),
                  sessionAuthProfileId: options?.configuredFallbackProfileId,
                  sessionAuthProfileSource: options?.configuredFallbackProfileId
                    ? "user"
                    : undefined,
                  harnessId: "openclaw",
                });
                expect(prepared.attempts[0]).toMatchObject({ kind: "profile", profileId: named });
                return "backup reply";
              },
            });
            if (cooled) {
              await expect(run).rejects.toThrow();
              expect(visits).toEqual([`${primary}/primary`]);
            } else {
              expect((await run).result).toBe("backup reply");
              expect(visits).toEqual([`${primary}/primary`, `${backup}/backup`]);
            }
          },
        );
      },
    );
  },
);
