import assert from "node:assert/strict";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createEmptyAgentDiscoveryStores,
  resolveModelAsync,
} from "../../agents/embedded-agent-runner/model.js";
import * as runEntryRuntime from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import { prepareEmbeddedRunAuthPlan } from "../../agents/embedded-agent-runner/run/auth-plan.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import type { AgentHarnessImplementation } from "../../agents/harness/types.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createRunResult,
  fallbackAttemptOptions,
  getExecuteAgentTurnForTest,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  useProductionEmbeddedRunExecutionParamsForTest,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const provider = "reply-account-fixture";
const otherProvider = "reply-origin-fixture";
const accountA = `${provider}:a`;
const accountB = `${provider}:b`;

it.each([
  { source: "auto", primary: provider, selected: accountA, expected: accountB },
  { source: "user", primary: provider, selected: accountA, expected: accountA },
  {
    source: "user",
    primary: otherProvider,
    selected: `${otherProvider}:a`,
    expected: accountB,
  },
] as const)(
  "dispatches a named backup after a $source account from $primary without changing the session",
  async ({ source, primary, selected, expected }) => {
    await useProductionEmbeddedRunExecutionParamsForTest();
    const followup = createFollowupRun({
      provider: primary,
      model: "primary",
      authProfileId: selected,
      authProfileIdSource: source,
      thinkingCatalog: [primary, provider].flatMap((candidate) =>
        ["primary", "backup"].map((id) => ({
          provider: candidate,
          id,
          name: id,
          input: ["text" as const],
        })),
      ),
    });
    followup.run.config = {
      agents: {
        defaults: {
          model: { primary: `${primary}/primary`, fallbacks: [`${provider}/backup@${accountB}`] },
        },
      },
      models: {
        providers: Object.fromEntries(
          [provider, otherProvider].map((id) => [
            id,
            {
              api: "openai-completions",
              baseUrl: "https://reply-account-fixture.invalid/v1",
              models: ["primary", "backup"].map((model) => ({
                id: model,
                name: model,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16000,
                maxTokens: 1000,
              })),
            },
          ]),
        ),
      },
      auth: { order: { [provider]: [accountA, accountB] } },
    };
    const entry: SessionEntry = {
      sessionId: followup.run.sessionId,
      updatedAt: 1,
      authProfileOverride: selected,
      authProfileOverrideSource: source,
    };
    const originalEntry = structuredClone(entry);
    const route = vi.spyOn(runEntryRuntime, "resolveRunEntryCandidateRoute");
    onTestFinished(() => route.mockRestore());
    state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
      runFallbackCandidate(params, provider, "backup", {
        ...fallbackAttemptOptions(params, "model_not_found"),
        configuredFallbackProfileId: accountB,
      }),
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult());
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute({
      ...createMinimalRunAgentTurnParams({
        followupRun: followup,
        sessionCtx: { Provider: "webchat", Surface: "webchat", MessageSid: "synthetic-message" },
      }),
      getActiveSessionEntry: () => entry,
    });
    expect(result.kind).toBe("success");
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider,
        model: "backup",
        authProfileId: expected,
        authProfileIdSource: "user",
      }),
    );
    expect(route).toHaveBeenCalledWith(
      expect.objectContaining({ provider, model: "backup", authProfileId: expected }),
    );
    expect(entry).toEqual(originalEntry);
    expect(followup.run.authProfileId).toBe(selected);
    expect(followup.run.authProfileIdSource).toBe(source);
  },
);

it.each([
  { topology: "different-provider", compatible: false },
  { topology: "different-provider", compatible: true },
  { topology: "same-provider", compatible: false },
  { topology: "probe-peer", compatible: false },
])(
  "materializes linked reply auth at the $topology model endpoint (compatible=$compatible)",
  async ({ topology, compatible }) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "reply-model-account-" },
      async (fixture) => {
        await useProductionEmbeddedRunExecutionParamsForTest();
        const primaryCredentialProvider = "reply-primary";
        const routed = "reply-routed";
        const primary = topology === "same-provider" ? routed : primaryCredentialProvider;
        const selected = primaryCredentialProvider + ":linked";
        const named = routed + ":named";
        const sharedEndpoint = "https://shared.example.test/v1";
        const backupEndpoint = compatible ? sharedEndpoint : "https://backup.example.test/v1";
        const credentialProvider = compatible ? primaryCredentialProvider : routed;
        const automatic = credentialProvider + ":automatic";
        const expected = compatible ? selected : named;
        const definition = (id: string) => ({
          id,
          name: id,
          reasoning: false,
          input: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16000,
          maxTokens: 1000,
        });
        const config: OpenClawConfig = {
          agents: {
            defaults: {
              model: { primary: primary + "/primary", fallbacks: [routed + "/backup@" + named] },
              models: {
                [primary + "/primary"]: { agentRuntime: { id: "openclaw" } },
                [routed + "/backup"]: { agentRuntime: { id: "openclaw" } },
              },
            },
          },
          models: {
            providers: {
              [primaryCredentialProvider]: {
                api: "openai-completions",
                auth: "api-key",
                baseUrl: sharedEndpoint,
                models: [definition("primary")],
              },
              [routed]: {
                api: "openai-completions",
                auth: "api-key",
                baseUrl: sharedEndpoint,
                models: [
                  { ...definition("primary"), baseUrl: sharedEndpoint },
                  { ...definition("backup"), baseUrl: backupEndpoint },
                ],
              },
            },
          },
          auth: {
            order: {
              [primaryCredentialProvider]: [
                primaryCredentialProvider + ":automatic",
                selected,
                ...(compatible ? [named] : []),
              ],
              [routed]: [routed + ":automatic", ...(!compatible ? [named] : [])],
            },
          },
        };
        await fixture.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        await fixture.writeAuthProfiles({
          version: 1,
          profiles: {
            [selected]: {
              type: "api_key",
              provider: primaryCredentialProvider,
              key: "synthetic-linked",
            },
            [primaryCredentialProvider + ":automatic"]: {
              type: "api_key",
              provider: primaryCredentialProvider,
              key: "synthetic-primary-automatic",
            },
            [routed + ":automatic"]: {
              type: "api_key",
              provider: routed,
              key: "synthetic-routed-automatic",
            },
            [named]: { type: "api_key", provider: credentialProvider, key: "synthetic-named" },
          },
        });
        const entry: SessionEntry = {
          sessionId: "reply-linked-model-endpoint",
          updatedAt: 1,
          authProfileOverride: selected,
          authProfileOverrideSource: "user-link",
        };
        if (topology === "probe-peer") {
          Object.assign(entry, {
            providerOverride: routed,
            modelOverride: "primary",
            modelOverrideSource: "auto",
            modelOverrideFallbackOriginProvider: primary,
            modelOverrideFallbackOriginModel: "primary",
          });
        }
        const originalEntry = structuredClone(entry);
        const followup = createFollowupRun({
          provider: primary,
          model: "primary",
          config,
          agentDir: fixture.agentDir(),
          workspaceDir: fixture.workspaceDir,
          sessionId: entry.sessionId,
          sessionKey: "agent:main:reply-linked-model-endpoint",
          authProfileId: selected,
          authProfileIdSource: resolveCollapsedSessionAuthPinSource(entry),
          autoFallbackPrimaryProbe:
            topology === "probe-peer"
              ? {
                  provider: primary,
                  model: "primary",
                  fallbackProvider: routed,
                  fallbackModel: "primary",
                  fallbackAuthProfileId: selected,
                  fallbackAuthProfileIdSource: "user",
                }
              : undefined,
          thinkingCatalog: [
            { provider: primary, id: "primary", input: ["text"] },
            { provider: routed, id: "backup", input: ["text"] },
          ],
        });
        const metadataSnapshot = createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "reply-endpoint-fixture",
              providers: [primaryCredentialProvider, routed],
              providerAuthAliases: {
                [routed]: { provider: primaryCredentialProvider, baseUrls: [sharedEndpoint] },
              },
            },
          ],
        });
        await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry: createEmptyPluginRegistry() },
          async () => {
            const profiles: string[][] = [];
            const route = vi.spyOn(runEntryRuntime, "resolveRunEntryCandidateRoute");
            onTestFinished(() => route.mockRestore());
            state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
              runFallbackCandidate(params, routed, "backup", {
                ...fallbackAttemptOptions(params, "model_not_found"),
                configuredFallbackProfileId: named,
              }),
            );
            state.runEmbeddedAgentMock.mockImplementationOnce(
              async (attempt: RunEmbeddedAgentParams) => {
                assert(attempt.provider);
                assert(attempt.model);
                const resolved = await resolveModelAsync(
                  attempt.provider,
                  attempt.model,
                  fixture.agentDir(),
                  attempt.config,
                  {
                    ...createEmptyAgentDiscoveryStores(),
                    modelIdSource: "selected",
                    workspaceDir: fixture.workspaceDir,
                  },
                );
                const initialModel = resolved.model;
                assert(initialModel, resolved.error);
                let runtimeModel = initialModel;
                let harness: AgentHarnessImplementation = {
                  id: "openclaw",
                  label: "Reply auth preparation fixture",
                  supports: () => ({ supported: true }),
                  runAttempt: async () => {
                    throw new Error("No provider execution in auth preparation proof");
                  },
                };
                const prepared = await prepareEmbeddedRunAuthPlan({
                  assertCurrent: () => attempt.abortSignal?.throwIfAborted(),
                  runParams: attempt,
                  provider: attempt.provider,
                  modelId: attempt.model,
                  model: initialModel,
                  agentDir: fixture.agentDir(),
                  workspaceDir: fixture.workspaceDir,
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
                const profileIds = prepared.preparedAuthAttempts.flatMap((item) =>
                  item.kind === "profile" ? [item.profileId] : [],
                );
                profiles.push(profileIds);
                return createRunResult("Prepared account: " + profileIds[0]);
              },
            );
            const execute = await getExecuteAgentTurnForTest();
            const result = await execute({
              ...createMinimalRunAgentTurnParams({
                followupRun: followup,
                sessionCtx: {
                  Provider: "webchat",
                  Surface: "webchat",
                  MessageSid: "synthetic-message",
                },
              }),
              getActiveSessionEntry: () => entry,
            });
            expect(result.kind).toBe("success");
            expect(profiles).toHaveLength(1);
            expect(profiles[0]?.[0]).toBe(expected);
            expect(profiles[0]).toContain(automatic);
            expect(route).toHaveBeenCalledWith(
              expect.objectContaining({
                provider: routed,
                model: "backup",
                authProfileId: expected,
              }),
            );
            expect(entry).toEqual(originalEntry);
            expect(followup.run.authProfileId).toBe(selected);
            expect(followup.run.authProfileIdSource).toBe("user");
          },
        );
      },
    );
  },
);
