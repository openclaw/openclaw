import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as setupAccess from "../agents/auth-profiles/setup-access.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { fingerprintResolvedProviderAuth } from "../agents/execution-auth-binding.js";
import * as modelAuth from "../agents/model-auth.js";
import { readConfigFileSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolvePluginArtifactDeclaredSurface } from "../plugins/capability-artifact.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { computeDeclaredSurfaceHash } from "../plugins/declared-surface-hash.js";
import { resolvePluginNpmProjectDir } from "../plugins/install-paths.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../plugins/installed-plugin-index-records.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import * as providerChoices from "../plugins/provider-auth-choices.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createNonExitingRuntime } from "../runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { activateSetupInference } from "./setup-inference-activate.js";

// mock-isolation: Setup probes replace model I/O without loading the embedded runtime.
vi.mock("../agents/embedded-agent.js", () => ({ runEmbeddedAgent: vi.fn() }));

const prepareProvider = vi.hoisted(() =>
  vi.fn<
    typeof import("../plugins/provider-auth-choice.js").prepareAuthChoiceLoadedPluginProvider
  >(),
);
const providerId = "fixture-provider";
const modelRef = `${providerId}/fixture-model`;
const writeJson = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
vi.mock("../plugins/provider-auth-choice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-auth-choice.js")>()),
  prepareAuthChoiceLoadedPluginProvider: prepareProvider,
}));

afterEach(() => {
  vi.restoreAllMocks();
  prepareProvider.mockReset();
  resetPluginLoaderTestStateForTest();
});

it.each([
  ["none", false, false],
  ["plugin during probe", true, false],
  ["connection after commit", false, true],
] as const)(
  "binds a newly installed provider to its real artifact (change: %s)",
  (_change, replaceDuringProbe, restoreAfterCommit) =>
    withOpenClawTestState(
      { label: "provider-install-owner", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await state.writeConfig({
          gateway: {
            mode: "local",
            // Keep rollback size checks from masking the route-drift assertion.
            controlUi: {
              enabled: false,
              allowedOrigins: [
                "https://setup-fixture-1.example.test",
                "https://setup-fixture-2.example.test",
                "https://setup-fixture-3.example.test",
                "https://setup-fixture-4.example.test",
              ],
            },
          },
          agents: {
            defaults: { workspace: state.workspaceDir },
            entries: { main: { workspace: state.workspaceDir } },
          },
          plugins: { entries: {} },
        });
        const originalBytes = await fs.readFile(state.configPath, "utf8");
        const original = await readConfigFileSnapshot();
        let committing = false;
        let edited = false;
        const withSetupCredentialAccess = setupAccess.withSetupCredentialAccess;
        vi.spyOn(setupAccess, "withSetupCredentialAccess").mockImplementation(
          async (params, run) => {
            if (restoreAfterCommit && committing && !edited) {
              // Like the probe artifact replacement, mutate the real fixture at the ownership boundary.
              await fs.writeFile(state.configPath, originalBytes, "utf8");
              edited = true;
            }
            return await withSetupCredentialAccess(params, run);
          },
        );
        const runningMetadata = resolvePluginMetadataSnapshot({
          config: original.runtimeConfig,
          workspaceDir: state.workspaceDir,
          env: process.env,
          allowCurrent: false,
        });
        const runningRegistry = createEmptyPluginRegistry();
        setActivePluginRegistry(runningRegistry);
        const projectRoot = resolvePluginNpmProjectDir({
          npmDir: state.statePath("npm"),
          packageName: "@fixture/provider",
        });
        const pluginRoot = path.join(projectRoot, "node_modules", "@fixture", "provider");
        const pluginEntry = path.join(pluginRoot, "index.cjs");
        const pluginSource = `module.exports = {
        id: "fixture-provider", register(api) {
          api.registerProvider({ id: "fixture-provider", label: "Fixture", auth: [] });
        }
      };\n`;
        const integrity = "sha512-" + createHash("sha512").update(pluginSource).digest("base64");
        const resolvedAuth = {
          apiKey: "synthetic-owner-key",
          source: "config",
          mode: "api-key" as const,
        };
        const authFingerprint = fingerprintResolvedProviderAuth(resolvedAuth);
        if (!authFingerprint) {
          throw new Error("Synthetic credential has no fingerprint");
        }
        let trustedRecord: PluginInstallRecord | undefined;
        prepareProvider.mockImplementation(async (params, consume) => {
          // Acquisition and auth are synthetic. Discovery, runtime registration,
          // owner fingerprints, activation checks, and final promotion are real.
          await fs.mkdir(pluginRoot, { recursive: true });
          await writeJson(path.join(projectRoot, "package.json"), {
            private: true,
            dependencies: { "@fixture/provider": "1.0.0" },
          });
          await writeJson(path.join(pluginRoot, "package.json"), {
            name: "@fixture/provider",
            version: "1.0.0",
            openclaw: { extensions: ["./index.cjs"] },
          });
          await writeJson(path.join(pluginRoot, "openclaw.plugin.json"), {
            id: providerId,
            providers: [providerId],
            configSchema: { type: "object", properties: {}, additionalProperties: false },
          });
          await fs.writeFile(pluginEntry, pluginSource);
          const config: OpenClawConfig = structuredClone(params.config);
          ((config.plugins ??= {}).entries ??= {})[providerId] = { enabled: true };
          config.models = {
            providers: {
              [providerId]: {
                baseUrl: "https://provider.example/v1",
                api: "openai-completions",
                models: [],
              },
            },
          };
          const acceptedSurface = resolvePluginArtifactDeclaredSurface(pluginRoot, process.env, {
            config,
          });
          trustedRecord = {
            source: "npm",
            spec: "@fixture/provider@1.0.0",
            installPath: pluginRoot,
            resolvedName: "@fixture/provider",
            resolvedVersion: "1.0.0",
            integrity,
            acceptedSurface,
            acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
            acceptedSurfaceAt: "2026-09-06T00:00:00.000Z",
            acceptedSurfaceIntegrity: integrity,
          };
          return await consume(
            {
              config,
              agentModelOverride: modelRef,
              authProfiles: [
                {
                  profileId: "fixture-provider:default",
                  credential: {
                    type: "api_key",
                    provider: providerId,
                    key: "synthetic-owner-key",
                  },
                },
              ],
              pendingPluginInstalls: { [providerId]: trustedRecord },
              persistAuthProfiles: async () => {},
            },
            { id: providerId, label: "Fixture", auth: [] },
          );
        });
        const phases: string[] = [];
        const runEmbeddedAgent = vi.fn<typeof embeddedAgent.runEmbeddedAgent>(async (params) => {
          phases.push("probe");
          params.onSuccessfulAuthBinding?.({
            authProfileId: params.authProfileId,
            authFingerprint,
            agentHarnessId: "openclaw",
            modelId: "fixture-model",
            modelApi: "openai-completions",
          });
          if (replaceDuringProbe) {
            await fs.writeFile(pluginEntry, pluginSource + "// Replaced artifact.\n");
          }
          return {
            meta: {
              durationMs: 1,
              finalAssistantVisibleText: "OK",
              executionTrace: {
                winnerProvider: providerId,
                winnerModel: "fixture-model",
              },
            },
          };
        });
        vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(runEmbeddedAgent);
        await withPluginRuntimeGenerationScope(
          {
            metadataSnapshot: runningMetadata,
            pluginRegistry: runningRegistry,
          },
          async () => {
            vi.spyOn(modelAuth, "resolveApiKeyForProviderCore").mockImplementation(
              async (params) => ({ ...resolvedAuth, profileId: params.profileId }),
            );
            vi.spyOn(providerChoices, "resolveManifestProviderAuthChoice").mockReturnValue({
              pluginId: providerId,
              providerId,
              methodId: "key",
              choiceId: "fixture-provider-key",
              choiceLabel: "Fixture",
              appGuidedSecret: true,
            });
            const result = await activateSetupInference({
              kind: "provider-auth",
              authChoice: "fixture-provider-key",
              agentId: "main",
              workspace: state.workspaceDir,
              surface: "gateway",
              recordSetupAudit: false,
              runtime: createNonExitingRuntime(),
              onPreparationComplete: () => phases.push("prepared"),
              onCommitStarted: () => {
                committing = true;
              },
              prompter: createWizardPrompter(),
            });
            if (restoreAfterCommit) {
              expect(edited).toBe(true);
              expect(result).toEqual({
                ok: false,
                status: "auth",
                error:
                  "The connection changed before credential activation. Test the saved sign-in again.",
              });
              expect(await fs.readFile(state.configPath, "utf8")).toBe(originalBytes);
              const profiles = (
                await loadAuthProfileStoreWithoutExternalProfilesAsync(
                  resolveAgentDir(original.runtimeConfig, "main"),
                )
              ).profiles;
              expect(
                Object.values(profiles).find((profile) => profile.provider === providerId)?.setup,
              ).toEqual(expect.any(Object));
            } else if (replaceDuringProbe) {
              expect(result).toMatchObject({
                ok: false,
                status: "auth",
                error: expect.stringContaining("owner plugin runtime changed"),
              });
              expect(await fs.readFile(state.configPath, "utf8")).toBe(originalBytes);
            } else {
              expect(result).toMatchObject({ ok: true, modelRef });
              // The running generation intentionally retains its pre-install cache.
              const records = await withPluginLifecycleLease(
                {},
                async () =>
                  await readPersistedInstalledPluginIndexInstallRecordsAsync({
                    stateDir: state.stateDir,
                  }),
              );
              if (!trustedRecord) {
                throw new Error("Installer did not prepare a trusted record");
              }
              expect(records?.[providerId]).toMatchObject(trustedRecord);
              const committed = await readConfigFileSnapshot();
              expect(committed.sourceConfig.plugins?.installs).toBeUndefined();
              const profiles = (
                await loadAuthProfileStoreWithoutExternalProfilesAsync(
                  resolveAgentDir(committed.config, "main"),
                )
              ).profiles;
              const credential = Object.values(profiles).find(
                (profile) => profile.provider === providerId,
              );
              expect(credential).toBeDefined();
              expect(credential?.setup).toBeUndefined();
            }
            expect(phases).toEqual(["prepared", "probe"]);
            expect(getActivePluginRegistry()).toBe(runningRegistry);
            expect(getCurrentPluginMetadataSnapshot({ config: original.runtimeConfig })).toBe(
              runningMetadata,
            );
            expect(runningMetadata.byPluginId.has(providerId)).toBe(false);
          },
        );
      },
    ),
);
