import { expect, it } from "vitest";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import {
  apiKey,
  model as definition,
  provider as modelProvider,
} from "../../agents/model-catalog-fixtures.test-support.js";
import { prepareResolvedAuthPlanFixture } from "../../agents/runtime-plan/prepare-auth.test-support.js";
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

it.each([
  { topology: "linked", compatible: true, source: "user", expected: "reply-primary:linked" },
  { topology: "probe-peer", compatible: false, source: "user", expected: "reply-routed:named" },
  { topology: "automatic", compatible: true, source: "auto", expected: "reply-routed:named" },
] as const)(
  "materializes the $topology reply account at the model endpoint",
  async ({ topology, compatible, source, expected }) => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "reply-model-account-" },
      async (fixture) => {
        await useProductionEmbeddedRunExecutionParamsForTest();
        const primaryCredentialProvider = "reply-primary";
        const routed = "reply-routed";
        const primary = primaryCredentialProvider;
        const selected = primaryCredentialProvider + ":linked";
        const named = routed + ":named";
        const sharedEndpoint = "https://shared.example.test/v1";
        const backupEndpoint = compatible ? sharedEndpoint : "https://backup.example.test/v1";
        const credentialProvider = compatible ? primaryCredentialProvider : routed;
        const automatic = credentialProvider + ":automatic";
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
              [primaryCredentialProvider]: modelProvider(sharedEndpoint, ["primary"], {
                auth: "api-key",
              }),
              [routed]: modelProvider(
                sharedEndpoint,
                [
                  { ...definition("primary"), baseUrl: sharedEndpoint },
                  { ...definition("backup"), baseUrl: backupEndpoint },
                ],
                { auth: "api-key" },
              ),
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
            [selected]: apiKey(primaryCredentialProvider, "synthetic-linked"),
            [primaryCredentialProvider + ":automatic"]: apiKey(
              primaryCredentialProvider,
              "synthetic-primary-automatic",
            ),
            [routed + ":automatic"]: apiKey(routed, "synthetic-routed-automatic"),
            [named]: apiKey(credentialProvider, "synthetic-named"),
          },
        });
        const entry: SessionEntry = {
          sessionId: "reply-linked-model-endpoint",
          updatedAt: 1,
          authProfileOverride: selected,
          authProfileOverrideSource: source === "user" ? "user-link" : "auto",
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
            state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
              runFallbackCandidate(params, routed, "backup", {
                ...fallbackAttemptOptions(params, "model_not_found"),
                configuredFallbackProfileId: named,
              }),
            );
            state.runEmbeddedAgentMock.mockImplementationOnce(
              async (attempt: RunEmbeddedAgentParams) => {
                const prepared = await prepareResolvedAuthPlanFixture(attempt, {
                  agentDir: fixture.agentDir(),
                  workspaceDir: fixture.workspaceDir,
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
            expect(entry).toEqual(originalEntry);
            expect(followup.run.authProfileId).toBe(selected);
            expect(followup.run.authProfileIdSource).toBe(source);
          },
        );
      },
    );
  },
);
