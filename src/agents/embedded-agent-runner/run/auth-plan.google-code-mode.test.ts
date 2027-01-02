import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { buildGoogleInteractionsParams } from "../../../../packages/ai/src/providers/google-interactions-request.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { Model } from "../../../llm/types.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { extractModelCompat } from "../../../plugins/provider-model-compat.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import type { ProviderPlugin } from "../../../plugins/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  prepareSystemAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { createOpenClawCodingToolsInternal } from "../../agent-tools.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { modelCatalogRowToEntry } from "../../model-catalog-entry.js";
import { loadManifestModelProviderConfigs } from "../../model-catalog-manifest.js";
import { createDiscoveredAgentModelNormalizer } from "../../model-discovery-normalize.js";
import { capturePreparedModelRuntimeCatalog } from "../../prepared-model-runtime.capture.js";
import { prepareModelCatalogPublication } from "../../prepared-model-runtime.catalog-publication.js";
import { createCatalogInventoryPublisher } from "../../prepared-model-runtime.catalog-source.js";
import type {
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeSnapshot,
} from "../../prepared-model-runtime.types.js";
import { AuthStorage } from "../../sessions/auth-storage.core.js";
import { ModelRegistry } from "../../sessions/model-registry.core.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { resolveModelAsync } from "../model.js";
import { resolveBundledStaticCatalogModel } from "../model.static-catalog.js";
import { buildAttemptSystemPrompt } from "./attempt-system-prompt.js";
import { prepareEmbeddedRunAuthPlan } from "./auth-plan.js";
import { selectEmbeddedRunHarness } from "./model-harness.js";

it("keeps Code Mode and orders Google subscriptions across catalog changes", async () => {
  await withOpenClawTestState({ label: "google-cold-auth-route" }, async (state) => {
    const config: OpenClawConfig = {};
    const provider = "google";
    const modelId = "gemini-4-neon";
    const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
    const profileId = "google:route-fixture";
    const subscription = {
      type: "oauth",
      provider,
      access: "synthetic-google-access",
      refresh: "synthetic-google-refresh",
      expires: Date.now() + 3_600_000,
    };
    await state.writeAuthProfiles({
      version: 1,
      profiles: { [profileId]: subscription },
    });
    const googleRoot = path.resolve(import.meta.dirname, "../../../../extensions/google");
    const manifest = loadPluginManifest(googleRoot);
    if (!manifest.ok) {
      throw new Error(manifest.error);
    }
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ ...manifest.manifest, rootDir: googleRoot }],
    });
    const api = await loadBundledPluginFacade<{ buildGoogleProvider(): ProviderPlugin }>({
      pluginId: "google",
      artifactBasename: "api.js",
    });
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: "google",
      source: "test",
      provider: api.buildGoogleProvider(),
    });
    const descriptor = expectDefined(
      resolveBundledStaticCatalogModel({
        provider,
        modelId,
        cfg: config,
        metadataSnapshot,
        includeRuntimeDiscovery: true,
      }),
      "bundled Neon description",
    );
    const template = ModelRegistry.create(AuthStorage.inMemory(), state.path("models.json"), {
      config,
      modelsJsonContents: null,
      pluginCatalogs: [],
      pluginMetadataSnapshot: metadataSnapshot,
      staticProviderConfigs: loadManifestModelProviderConfigs({
        config,
        metadataSnapshot,
        providerIds: [provider],
      }),
    });
    const inventoryOwner: Pick<PreparedModelRuntimeOwner, "catalogInventory"> = {};
    const publish = createCatalogInventoryPublisher(inventoryOwner);
    const source: PreparedModelRuntimeSnapshot = {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: state.agentDir(),
        config,
        metadataSnapshot,
        createStores: (publishedModels, selectedModel) => {
          const authStorage = AuthStorage.inMemory();
          return {
            authStorage,
            modelRegistry: template.fork(authStorage, publishedModels, selectedModel),
          };
        },
      }),
      pluginRegistry: registry,
      routeModelResolutionMemo: new Map(),
      readPublishedModels: () => inventoryOwner.catalogInventory?.runtimeModels,
      readFullModelCatalog: () => inventoryOwner.catalogInventory?.catalog,
    };
    const prepareTurn = async (
      index: number,
      sessionProfileId?: string,
      rateLimitRotation?: Parameters<typeof prepareEmbeddedRunAuthPlan>[0]["rateLimitRotation"],
    ) => {
      const admission = prepareSystemAgentRunAdmission(
        config,
        `google-route-${index}`,
        "main",
        "test",
      );
      const admittedRunContext = await admission.admit("embedded");
      const assertCurrent = expectDefined(
        resolveAdmittedRunActiveAssertion(admittedRunContext),
        "admitted run active assertion",
      );
      const snapshot = capturePreparedModelRuntimeCatalog(source, source);
      try {
        return await withPluginRuntimeGenerationScope(snapshot, async () => {
          const stores = snapshot.createStores();
          const resolved = await resolveModelAsync(provider, modelId, state.agentDir(), config, {
            ...stores,
            preparedModelRuntime: snapshot,
            allowBundledStaticCatalogFallback: true,
            assertCurrent,
            workspaceDir: state.workspaceDir,
          });
          let model: Model = expectDefined(
            resolved.model,
            resolved.error ?? "initial Google model",
          );
          const runParams = {
            sessionId: "google-cold-route-session",
            sessionKey: "agent:main:google-cold-route-session",
            runId: `google-route-${index}`,
            agentId: "main",
            ...(sessionProfileId
              ? { authProfileId: sessionProfileId, authProfileIdSource: "auto" as const }
              : {}),
            workspaceDir: state.workspaceDir,
            prompt: "Synthetic route preparation",
            timeoutMs: 5_000,
            config,
          };
          let harness = selectEmbeddedRunHarness({ runParams, provider, modelId, model });
          const auth = await prepareEmbeddedRunAuthPlan({
            assertCurrent,
            rateLimitRotation,
            runParams,
            provider,
            modelId,
            model,
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            nativeModelOwned: false,
            ...stores,
            preparedModelRuntime: snapshot,
            getAgentHarness: () => harness,
            setAgentHarness: (next) => {
              harness = next;
            },
            getRuntimeModel: () => model,
            getEffectiveModel: () => model,
            applyResolvedRuntimeModel: (next) => {
              model = next;
            },
            selectHarnessForPreparedAttempts: (candidate, attempts) =>
              selectEmbeddedRunHarness({
                runParams,
                provider,
                modelId,
                model: candidate,
                attempts,
              }),
          });
          expect(auth.activePreparedAuthPlan.modelRoute?.authRequirement).toBe("subscription");
          if (rateLimitRotation) {
            expect(auth.preparedAuthAttempts[0]?.profileId).toBe(
              rateLimitRotation.profileId ?? sessionProfileId,
            );
          } else if (sessionProfileId) {
            expect(
              auth.preparedAuthAttempts
                .slice(0, 2)
                .map(({ profileId: id, plan }) => [id, plan.modelRoute?.authRequirement]),
            ).toEqual([
              [sessionProfileId, "subscription"],
              ["google:second", "subscription"],
            ]);
          }
          expect(model).toMatchObject({
            provider,
            api: "google-interactions",
            baseUrl,
            id: modelId,
          });
          expect
            .soft(extractModelCompat(model)?.codeMode, `turn ${index} runtime model`)
            .toBe("preferred");
          const runtime = createAgentHarnessToolSurfaceRuntimeCore({
            config,
            model,
            modelProvider: provider,
            modelId,
            agentId: "main",
            sessionKey: runParams.sessionKey,
            modelToolsEnabled: true,
          });
          try {
            const tools = createOpenClawCodingToolsInternal({
              config,
              modelProvider: provider,
              modelId,
              workspaceDir: state.workspaceDir,
              sessionKey: runParams.sessionKey,
              wrapBeforeToolCallHook: false,
            });
            const compacted = runtime.compactTools(tools);
            const prompt = await buildAttemptSystemPrompt({
              isRawModelRun: false,
              embeddedSystemPrompt: {
                workspaceDir: state.workspaceDir,
                config,
                agentId: "main",
                tools: compacted.tools,
                codeModeActive: runtime.plan.codeModeControlsEnabled,
              },
              transformSystemPrompt: (text) => text,
            });
            return buildGoogleInteractionsParams(
              { ...model, api: "google-interactions", compat: undefined },
              {
                systemPrompt: prompt.systemPrompt,
                tools: compacted.tools,
                messages: [{ role: "user", content: "Synthetic turn", timestamp: index }],
              },
            );
          } finally {
            runtime.cleanup();
          }
        });
      } finally {
        admission.close();
      }
    };
    const first = await prepareTurn(1);
    const exec = expectDefined(
      first.tools?.find((tool) => tool.name === "exec"),
      "first request exec",
    );
    expect
      .soft(exec.parameters, "first selected-route request must use Code Mode")
      .toMatchObject({ required: ["code"] });
    await withPluginRuntimeGenerationScope(source, async () => {
      const normalized = createDiscoveredAgentModelNormalizer(state.agentDir(), { config })(
        descriptor,
      );
      const entry = modelCatalogRowToEntry(normalized);
      const publication = prepareModelCatalogPublication(
        {
          entries: [entry],
          routeVariants: [entry],
          providerOutcomes: [{ provider, status: "ready", listedModelIds: [modelId] }],
        },
        new Map([[provider, [normalized]]]),
        inventoryOwner.catalogInventory,
        {
          providerAuthLabels: new Map(),
          authStore: { version: 1, profiles: {} },
          authModes: { google: "oauth" },
          credentials: {
            google: {
              type: "oauth",
              access: "synthetic-google-access",
              refresh: "synthetic-google-refresh",
              expires: Date.now() + 3_600_000,
            },
          },
        },
        (id) => id,
      );
      publish({
        ...publication,
        key: "google-route-catalog",
        pluginFingerprint: "google-manifest",
        nativeSource: "none",
        providers: new Map([[provider, { source: "fixture", credentials: "fixture" }]]),
      });
    });
    const second = await prepareTurn(2);
    expect
      .soft(JSON.stringify(second.tools), "complete request tool bytes")
      .toBe(JSON.stringify(first.tools));
    expect(second.system_instruction, "complete request system bytes").toBe(
      first.system_instruction,
    );
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [profileId]: subscription,
        "google:second": { ...subscription, access: "synthetic-second", refresh: "synthetic-2" },
        "google:key": { type: "api_key", provider, key: "synthetic-key" },
      },
      order: { google: ["google:second", profileId, "google:key"] },
    });
    await prepareTurn(3, profileId);
    const previous = { provider, modelId, previousProfileId: profileId };
    await prepareTurn(4, profileId, { ...previous, profileId: "google:second" });
    await state.writeAuthProfiles({
      version: 1,
      profiles: { [profileId]: subscription },
    });
    await expect(
      prepareTurn(5, profileId, { ...previous, profileId: "google:second" }),
    ).rejects.toMatchObject({ reason: "rate_limit", provider, model: modelId });
    await expect(
      prepareTurn(6, profileId, {
        ...previous,
        source: { kind: "direct", authorization: "declared", evidence: "provider-config" },
      }),
    ).rejects.toMatchObject({ reason: "rate_limit", provider, model: modelId });
  });
});
