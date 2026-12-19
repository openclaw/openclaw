import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareAgentCommandExecutionIdentity } from "../agent-command-execution-identity.js";
import { prepareStoredAgentCommand } from "../agent-command.prepared-config.test-support.js";
import * as authStoreRuntime from "../auth-profiles/store-runtime.js";
import { createRetryController } from "../embedded-agent-runner/run/failover-retry-controller.test-support.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent.js";
import { FailoverError } from "../failover/error.js";
import * as harnessRuntime from "../harness/runtime-plugin.js";
import {
  apiKey,
  model as definition,
  provider as modelProvider,
} from "../model-catalog-fixtures.test-support.js";
import { prepareResolvedAuthPlanFixture } from "../runtime-plan/prepare-auth.test-support.js";
import { resolveCommandAuthProfileSelection } from "./attempt-auth-selection.js";
import { makeSessionEntry } from "./attempt-execution.cli.test-support.js";
import { resolveEmbeddedModelSelection } from "./model-selection.js";
import { runEmbeddedAgentAttempt } from "./run-embedded-attempt.js";

const runEmbeddedAgent = vi.hoisted(() => vi.fn());
vi.mock(import("../embedded-agent.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runEmbeddedAgent,
}));

beforeEach(() => {
  runEmbeddedAgent.mockReset();
});
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const endpoint = "https://accounts.example.test/v1";
const directEndpoint = "https://direct.example.test/v1";
const selected = "account-primary:selected";

it.each([
  {
    name: "compatible model endpoint",
    primary: "account-primary",
    backup: "account-routed",
    backupEndpoint: endpoint,
    expected: selected,
    recovery: false,
  },
  {
    name: "validated origin endpoint",
    primary: "account-routed",
    backup: "account-primary",
    backupEndpoint: endpoint,
    expected: selected,
    recovery: false,
  },
  {
    name: "same provider with different endpoints",
    primary: "account-routed",
    backup: "account-routed",
    backupEndpoint: directEndpoint,
    expected: "account-routed:named",
    recovery: false,
  },
  {
    name: "linked recovery before a model-scoped backup",
    primary: "account-primary",
    backup: "account-routed",
    backupEndpoint: directEndpoint,
    expected: "account-routed:named",
    recovery: true,
  },
])(
  "uses the selected credential realm for a command with $name",
  async ({ primary, backup, backupEndpoint, expected, recovery }) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "command-account-entry-" },
      async (state) => {
        const named = `${backup}:named`;
        const credentialProvider =
          backupEndpoint === endpoint ? "account-primary" : "account-routed";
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
              "account-primary": modelProvider(endpoint, ["primary", "backup"], {
                auth: "api-key",
              }),
              "account-routed": modelProvider(
                recovery ? endpoint : directEndpoint,
                [
                  { ...definition("primary"), baseUrl: endpoint },
                  { ...definition("backup"), baseUrl: backupEndpoint },
                ],
                { auth: "api-key" },
              ),
            },
          },
          auth: {
            order: {
              "account-primary": [
                "account-primary:automatic",
                selected,
                ...(recovery ? ["account-primary:third"] : []),
                ...(credentialProvider === "account-primary" ? [named] : []),
              ],
              "account-routed": [
                "account-routed:automatic",
                ...(credentialProvider === "account-routed" ? [named] : []),
              ],
            },
          },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [selected]: apiKey("account-primary", "synthetic-selected"),
            "account-primary:automatic": apiKey("account-primary", "synthetic-automatic"),
            "account-routed:automatic": apiKey("account-routed", "synthetic-routed"),
            ...(recovery
              ? { "account-primary:third": apiKey("account-primary", "synthetic-third") }
              : {}),
            [named]: apiKey(credentialProvider, "synthetic-named"),
          },
        });
        const metadataSnapshot = createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "account-endpoint-fixture",
              providers: ["account-primary", "account-routed"],
              providerAuthAliases: {
                "account-routed": { provider: "account-primary", baseUrls: [endpoint] },
              },
            },
          ],
        });
        vi.spyOn(harnessRuntime, "ensureSelectedAgentHarnessPlugin").mockResolvedValue(undefined);
        vi.stubEnv("OPENCLAW_TRAJECTORY", "0");
        await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry: createEmptyPluginRegistry() },
          async () => {
            await using prepared = await prepareStoredAgentCommand(
              cfg,
              makeSessionEntry("command-account-entry", {
                providerOverride: primary,
                modelOverride: "primary",
                modelOverrideSource: "auto",
                modelOverrideFallbackOriginProvider: primary,
                modelOverrideFallbackOriginModel: "primary",
                authProfileOverride: selected,
                authProfileOverrideSource: recovery ? "user-link" : "user",
              }),
              {
                message: "Finish using my selected account",
                sessionKey: "agent:main:account-entry",
                suppressPromptPersistence: true,
                deferWorkspaceBootstrap: true,
                timeout: "10",
              },
              metadataSnapshot,
            );
            const { opts, sessionEntry: entry } = prepared;
            assert(entry);
            const originalPin = {
              id: entry.authProfileOverride,
              source: entry.authProfileOverrideSource,
            };
            const modelSelection = await resolveEmbeddedModelSelection({
              ...prepared,
              suppressVisibleSessionEffects: false,
              runContext: {},
            });
            const lifecycleGeneration = getAgentEventLifecycleGeneration();
            const admission = prepareAgentCommandExecutionIdentity({
              opts,
              prepared,
              lifecycleGeneration,
              ingress: { kind: "system", boundary: "command-account-entry-test", state: "present" },
            });
            const visits: string[] = [];
            const backupProfiles: string[][] = [];
            runEmbeddedAgent.mockImplementation(
              async (
                attempt: Parameters<(typeof import("../embedded-agent.js"))["runEmbeddedAgent"]>[0],
              ) => {
                assert(attempt.provider);
                assert(attempt.model);
                const auth = await prepareResolvedAuthPlanFixture(attempt, {
                  agentDir: state.agentDir(),
                  workspaceDir: state.workspaceDir,
                });
                const ids = auth.preparedAuthAttempts.flatMap((item) =>
                  item.kind === "profile" ? [item.profileId] : [],
                );
                if (attempt.model === "primary") {
                  if (!recovery) {
                    visits.push("primary");
                    throw new FailoverError("Primary model unavailable", {
                      reason: "model_not_found",
                      provider: primary,
                      model: "primary",
                      status: 404,
                    });
                  }
                  expect(ids).toEqual([
                    selected,
                    "account-primary:automatic",
                    "account-primary:third",
                  ]);
                  let index = 0;
                  const controller = createRetryController({
                    fallbackConfigured: true,
                    runParams: { isFinalFallbackAttempt: attempt.isFinalFallbackAttempt },
                    runtime: { advanceAttemptAuthProfile: async () => ++index < ids.length },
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
                } else {
                  visits.push("backup");
                  backupProfiles.push(ids);
                }
                const text = attempt.model === "backup" ? "backup reply" : "primary recovery reply";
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
                recovery ? ["primary A", "primary B", "backup"] : ["primary", "backup"],
              );
              expect(backupProfiles).toHaveLength(1);
              expect(backupProfiles[0]?.[0]).toBe(expected);
              expect(backupProfiles[0]).toContain(`${credentialProvider}:automatic`);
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
