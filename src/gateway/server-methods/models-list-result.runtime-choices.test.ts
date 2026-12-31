import { Value } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ModelChoiceSchema } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import type { AgentHarnessV2 } from "../../agents/harness/types.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import { model as configuredModel } from "../../agents/model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import * as modelSelection from "../../agents/model-selection-shared.js";
import * as visibilityPolicy from "../../agents/model-visibility-policy.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { applyModelDefaults } from "../../config/defaults.js";
import * as providerModelConfig from "../../config/model-provider-config.js";
import {
  captureRuntimeConfigWithSource,
  getRuntimeConfigCapture,
} from "../../config/runtime-config-capture-state.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../test-helpers.env.js";
import { buildModelsListResult, prepareModelsListResult } from "./models-list-result.js";
import {
  createModelsListTestContext,
  modelAuthStore,
  requestModelsList,
  withModelsListState,
} from "./models-list-result.openai-routes.test-support.js";

function modelEntry(
  provider: string,
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    provider,
    id: "model",
    name: "Shared Model",
    contextWindow: 32_000,
    reasoning: false,
    input: ["text"],
    ...overrides,
  };
}
function nativeModel(base: ModelCatalogEntry, nativeRuntime: string, windowId: string) {
  return modelEntry(base.provider, {
    ...base,
    nativeRuntime,
    contextWindow: 128_000,
    reasoning: true,
    input: ["text", "image"],
    contextWindows: [
      { id: windowId, label: windowId === "large" ? "Large" : "Native", contextWindow: 128_000 },
    ],
    contextWindowDefault: windowId,
  });
}
function projectorFor(
  cfg: OpenClawConfig,
  snapshot: ModelCatalogSnapshot,
  extra: Partial<Parameters<typeof createModelCatalogDecisions>[0]>,
  provider?: string,
) {
  return createModelCatalogDecisions({
    cfg,
    agentId: "main",
    snapshot,
    metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }),
    preparedAuthStore: modelAuthStore(
      provider
        ? { [`${provider}:test`]: { type: "api_key", provider, key: "synthetic-test-key" } }
        : {},
    ),
    ...extra,
  });
}
function registryFor(id: string, overrides: Partial<AgentHarnessV2> = {}) {
  const harness: AgentHarnessV2 = {
    id,
    label: "Native fixture",
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
    ...overrides,
  };
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({ pluginId: harness.id, source: "test", harness });
  return registry;
}
function expectUnavailable(choice: unknown, selectable: boolean) {
  expect(choice).toMatchObject({ available: false });
  if (selectable) {
    expectMissing(choice, "unavailableReason");
  } else {
    expect(choice).toMatchObject({ unavailableReason: "unsupported-runtime" });
  }
}

function expectMissing(value: unknown, ...keys: string[]) {
  for (const key of keys) {
    expect(value).not.toHaveProperty(key);
  }
}
function pickerConfig(
  workspace: string,
  ref: string,
  runtime: string,
  pickerRuntimes: string[],
  modelPolicy?: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["modelPolicy"],
): OpenClawConfig {
  return {
    agents: {
      defaults: {
        workspace,
        model: ref,
        modelPolicy,
        models: { [ref]: { agentRuntime: { id: runtime }, pickerRuntimes } },
      },
    },
  };
}

function preparePicker(
  cfg: OpenClawConfig,
  snapshot: ModelCatalogSnapshot,
  extra: Partial<Parameters<typeof createModelCatalogDecisions>[0]>,
  provider?: string,
) {
  const loadGatewayModelCatalogSnapshot = vi.fn();
  const params = {
    source: {
      kind: "gateway",
      context: {
        getRuntimeConfig: () => cfg,
        loadGatewayModelCatalogSnapshot,
        logGateway: { debug: vi.fn() },
      },
    },
    agentId: "main",
    params: { view: "configured", includeDetails: true },
    preloadedCatalog: { agentId: "main", config: cfg, snapshot },
    preloadedOnly: true,
    catalogProjector: projectorFor(cfg, snapshot, extra, provider),
  } satisfies Parameters<typeof prepareModelsListResult>[0];
  return { params, loadGatewayModelCatalogSnapshot };
}

it("isolates configured picker metadata for literal provider-prefixed IDs", async () => {
  await withModelsListState(
    async (state) => {
      const ids = ["lab/vision", "vision"];
      const entries = ids.map((id) => modelEntry("lab", { id }));
      const lab = {
        baseUrl: "https://lab.example/v1",
        api: "openai-completions" as const,
        models: ids.map((id) => modelDefinition(id)),
      };
      const cfg: OpenClawConfig = {
        models: { providers: { lab } },
        agents: {
          defaults: {
            workspace: state.workspaceDir,
            model: { primary: "lab/vision", fallbacks: ["lab/lab/vision"] },
            modelPolicy: { allow: ["lab/vision"] },
            models: {
              "lab/vision": { alias: "Base", pickerRuntimes: ["base-alt"] },
              "lab/lab/vision": { alias: "Nested", pickerRuntimes: ["nested-alt"] },
            },
          },
        },
      };
      const { params } = preparePicker(
        cfg,
        { entries, routeVariants: entries },
        { pluginRegistry: createEmptyPluginRegistry() },
        "lab",
      );
      const prepared = await prepareModelsListResult({ ...params, includeManualSelection: true });
      const rows = prepared.read().models;
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === "vision")).toMatchObject({
        alias: "Base",
        tags: ["default", "configured"],
        manualSelectionAllowed: true,
        runtimeChoices: [{ agentRuntime: { id: "base-alt" }, available: false }],
      });
      expect(rows.find((row) => row.id === "lab/vision")).toMatchObject({
        alias: "Nested",
        tags: ["fallback#1", "configured"],
        manualSelectionAllowed: false,
        runtimeChoices: [{ agentRuntime: { id: "nested-alt" }, available: false }],
      });
    },
    { agentEnv: "main" },
  );
});

it.each([false, true, "revoked"] as const)(
  "indexes configured rows once while projecting several logical models (auth rejects: %s)",
  async (rejectAuth) => {
    await withModelsListState(
      async (state) => {
        const provider = "projection-fixture";
        const authFailure = new Error("Configured auth read rejected");
        let rejectAuthReads = false;
        const readAuth = vi.fn(() => {
          if (rejectAuthReads) {
            throw authFailure;
          }
          return undefined;
        });
        const configuredRowVisits = new Map<ModelDefinitionConfig, number>();
        const models = Array.from({ length: 17 }, (_, index): ModelDefinitionConfig => ({
          id: `model-${index}`,
          name: `Configured ${index}`,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          contextTokens: 16_000 + index,
          maxTokens: 4096,
        }));
        const configuredModels = new Proxy(models, {
          get(target, key, receiver) {
            if (key === Symbol.iterator) {
              return function* () {
                for (const model of target) {
                  configuredRowVisits.set(model, (configuredRowVisits.get(model) ?? 0) + 1);
                  yield model;
                }
              };
            }
            return Reflect.get(target, key, receiver);
          },
        });
        const selectedIndexes = [0, 4, 8, 12, 16];
        const entries: ModelCatalogEntry[] = selectedIndexes.map((index) => ({
          provider,
          id: `model-${index}`,
          name: `Catalog ${index}`,
          contextWindow: 8192,
          contextTokens: 2048,
        }));
        const cfg: OpenClawConfig = {
          agents: { defaults: { workspace: state.workspaceDir, model: `${provider}/model-0` } },
          models: {
            providers: {
              [provider]: {
                baseUrl: "https://models.example.test/v1",
                models: configuredModels,
                get apiKey() {
                  return readAuth();
                },
              },
            },
          },
        };
        const projector = projectorFor(cfg, { entries, routeVariants: entries }, {}, provider);
        const visitsAfterConstruction = new Map(configuredRowVisits);
        if (rejectAuth === "revoked") {
          const entered = createTestCheckpoint();
          const release = createDeferred();
          const revoked = new Error("Session changed before private auth evaluation");
          let current = true;
          readAuth.mockClear();
          const preparation = projector.projectCatalog({
            withCurrent: async <T>(consume: () => T): Promise<Awaited<T>> => {
              entered.resolve();
              await release.promise;
              if (!current) {
                throw revoked;
              }
              return await consume();
            },
          });
          void preparation.catch(() => {});
          try {
            await entered.waitBefore(preparation, "Catalog bypassed authority");
            current = false;
            release.resolve();
            await expect(preparation).rejects.toBe(revoked);
            expect(readAuth).not.toHaveBeenCalled();
          } finally {
            release.resolve();
            await preparation.catch(() => {});
          }
          return;
        }
        rejectAuthReads = rejectAuth;
        if (rejectAuth) {
          await expect(projector.projectCatalog()).rejects.toBe(authFailure);
          expect(configuredRowVisits).toEqual(visitsAfterConstruction);
          return;
        }
        const projected = await projector.projectCatalog();
        expect(projected).toMatchObject(
          selectedIndexes.map((index) => ({
            name: `Configured ${index}`,
            contextWindow: 32_000,
            contextTokens: 16_000 + index,
          })),
        );
        for (const [model, visits] of configuredRowVisits) {
          expect(visits - (visitsAfterConstruction.get(model) ?? 0)).toBeLessThanOrEqual(1);
        }
        const visitsAfterProjection = new Map(configuredRowVisits);
        expect(await projector.projectCatalog()).toBe(projected);
        expect(configuredRowVisits).toEqual(visitsAfterProjection);
      },
      { agentEnv: "main" },
    );
  },
);

it("bounds configured-row indexing through hydrated implicit OpenAI picker reads", async () => {
  await withModelsListState(
    async (state) => {
      const { validateConfigObjectRaw } = await import("../../config/validation-core.js");
      const ids = ["model-0", "model-4", "model-8", "model-12", "model-16"];
      const parsed = validateConfigObjectRaw({
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            model: "openai/model-0",
            modelPolicy: { allow: ids.map((id) => "openai/" + id) },
          },
        },
        models: {
          providers: {
            openai: {
              baseUrl: "http://127.0.0.1:9/v1",
              apiKey: "synthetic-test-key",
              models: Array.from({ length: 17 }, (_, index) => ({
                id: "model-" + index,
                name: "Configured " + index,
              })),
            },
          },
        },
      });
      if (!parsed.ok) {
        throw new Error(JSON.stringify(parsed.issues));
      }
      const metadata = createPluginMetadataSnapshotFixture({ plugins: [] });
      const cfg = captureRuntimeConfigWithSource(
        applyModelDefaults(parsed.config, { manifestRegistry: metadata.manifestRegistry }),
        parsed.config,
      );
      const runtimeRows = cfg.models?.providers?.openai?.models;
      const sourceRows = getRuntimeConfigCapture(cfg)?.source.models?.providers?.openai?.models;
      if (!runtimeRows || !sourceRows) {
        throw new Error("OpenAI fixture omitted its captured runtime/source rows");
      }
      expect(runtimeRows).toHaveLength(17);
      expect(sourceRows[0]?.reasoning).toBeUndefined();
      expect(runtimeRows[0]).toMatchObject({ reasoning: false, input: ["text"] });
      expect(cfg.models?.providers?.openai?.api).toBeUndefined();
      expect(runtimeRows.every((row) => row.api === undefined && !row.agentRuntime)).toBe(true);
      const entries = modelSelection
        .buildConfiguredModelCatalog({ cfg, manifestPlugins: metadata })
        .filter((entry) => ids.includes(entry.id));
      expect(entries).toHaveLength(5);
      const merge = providerModelConfig.resolveMergedModelProviderModels;
      let indexedRows = 0;
      const witness: typeof merge = (input) => {
        const result = merge(input);
        if (input.models && (input.models === runtimeRows || input.models === sourceRows)) {
          indexedRows += input.models.length;
        }
        return result;
      };
      using indexing = vi.spyOn(providerModelConfig, "resolveMergedModelProviderModels");
      indexing.mockImplementation(witness);

      const { params, loadGatewayModelCatalogSnapshot } = preparePicker(
        cfg,
        { entries, routeVariants: entries },
        {},
      );
      const afterConstruction = indexedRows;
      expect(afterConstruction, "Missing canonical construction witness").toBeGreaterThanOrEqual(
        runtimeRows.length,
      );
      const prepared = await prepareModelsListResult({
        ...params,
        params: { ...params.params, includeDefaultModels: false },
      });
      const afterPreparation = indexedRows;
      using rebuild = vi.spyOn(modelSelection, "buildConfiguredModelCatalog");
      const first = prepared.read();
      const afterFirstRead = indexedRows;
      expect(first.models.map(({ id }) => id).toSorted()).toEqual(ids.toSorted());
      for (const entry of entries) {
        expect(params.catalogProjector.evaluateEntry(entry, [entry])).toMatchObject({
          availability: true,
          evidence: "provider-config",
          selectedCredential: { source: "direct", provider: "openai", requirement: "api-key" },
          routeResolution: { kind: "routes", defaultRuntimeId: "openclaw" },
          selectedRoute: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            authRequirement: "api-key",
            runtimePolicy: { compatibleIds: ["openclaw"] },
          },
        });
      }
      for (const row of first.models) {
        expect(row).toMatchObject({
          provider: "openai",
          available: true,
          agentRuntime: { id: "openclaw", source: "implicit" },
        });
      }
      expect(prepared.read()).toEqual(first);
      expect(indexedRows).toBe(afterFirstRead);
      expect(rebuild).not.toHaveBeenCalled();
      expect(loadGatewayModelCatalogSnapshot).not.toHaveBeenCalled();
      expect(
        afterFirstRead - afterConstruction,
        JSON.stringify({ afterConstruction, afterPreparation, afterFirstRead }),
      ).toBeLessThanOrEqual(runtimeRows.length);
    },
    {
      agentEnv: "main",
      env: {
        ...WITHOUT_OPENAI_ENV_AUTH,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
        OPENCLAW_BUILD_PRIVATE_QA: undefined,
        OPENCLAW_QA_FORCE_RUNTIME: undefined,
      },
    },
  );
});

it.each(["selected", "alternative"] as const)(
  "uses the %s route's thinking settings when another provider owns policy",
  async (route) => {
    await withModelsListState(
      async (state) => {
        const provider = "picker-fixture";
        const nativeRuntime = "picker-native";
        const donor = modelEntry("policy-owner");
        const host = modelEntry(provider, {
          reasoning: true,
          thinkingPolicyProvider: donor.provider,
          compat: { thinkingLevels: ["low", "high"], defaultThinkingLevel: "high" },
        });
        const native = nativeModel(modelEntry(provider), nativeRuntime, "native-only");
        const alternative = route === "alternative";
        const cfg = pickerConfig(
          state.workspaceDir,
          `${provider}/model`,
          alternative ? nativeRuntime : "openclaw",
          alternative ? ["openclaw"] : [],
        );
        const snapshot: ModelCatalogSnapshot = {
          entries: [alternative ? native : host, donor],
          routeVariants: [native, host, donor],
        };
        const { params } = preparePicker(
          cfg,
          snapshot,
          { pluginRegistry: registryFor(nativeRuntime) },
          provider,
        );
        const prepared = await prepareModelsListResult(params);
        const row = prepared
          .read()
          .models.find((entry) => entry.provider === provider && entry.id === host.id);
        const choice = alternative ? row?.runtimeChoices?.[0] : row;
        expect(choice).toMatchObject({
          agentRuntime: { id: "openclaw" },
          reasoning: true,
          thinkingLevels: ["low", "high", "ultra"].map((id) => ({ id, label: id })),
          thinkingDefault: "high",
        });
        if (alternative) {
          expect(row).toMatchObject({
            agentRuntime: { id: nativeRuntime },
            contextWindow: 128_000,
          });
        }
      },
      { agentEnv: "main" },
    );
  },
);

it.each([true, false])(
  "checks recording on the selected built-in variant, not the native-first row (audio: %s)",
  async (audio) => {
    await withModelsListState(
      async (state) => {
        const provider = "picker-fixture";
        const nativeRuntime = "picker-native";
        const cfg = pickerConfig(state.workspaceDir, `${provider}/model`, nativeRuntime, [
          "openclaw",
        ]);
        cfg.gateway = { controlUi: { experimental: { audioRecordings: true } } };
        const host = modelEntry(provider, {
          api: "openai-responses",
          baseUrl: "https://picker.invalid/v1",
          input: audio ? ["text", "audio"] : ["text"],
        });
        const native = nativeModel(host, nativeRuntime, "native-only");
        native.input = audio ? ["text"] : ["text", "audio"];
        const { params } = preparePicker(
          cfg,
          { entries: [native], routeVariants: [native, host] },
          { pluginRegistry: registryFor(nativeRuntime) },
          provider,
        );
        const prepared = await prepareModelsListResult(params);
        const context = createModelsListTestContext({ cfg, catalog: [native] });
        context.readPreparedModelsList = async () => prepared.read();
        const response = await requestModelsList(context, {
          agentId: "main",
          view: "configured",
          includeDetails: true,
          recordingTarget: { provider, model: host.id, agentRuntime: "openclaw" },
        });
        expect(response.mock.calls[0]?.[1]).toMatchObject({
          models: [
            {
              agentRuntime: { id: nativeRuntime },
              runtimeChoices: [
                { agentRuntime: { id: "openclaw" }, available: true, input: host.input },
              ],
            },
          ],
          recording: { supported: audio },
        });
      },
      { agentEnv: "main" },
    );
  },
);

it.each([true, false])(
  "isolates an OpenClaw alternative from native-first metadata (host donor: %s)",
  async (hostDonor) => {
    await withModelsListState(
      async (state) => {
        const provider = "picker-fixture";
        const nativeRuntime = "picker-native";
        const cfg = pickerConfig(
          state.workspaceDir,
          `${provider}/model`,
          nativeRuntime,
          ["openclaw"],
          {
            allow: [`${provider}/manual`],
          },
        );
        const host = modelEntry(provider);
        const native = nativeModel(host, nativeRuntime, "native-only");
        const snapshot: ModelCatalogSnapshot = {
          entries: [native],
          routeVariants: [native, ...(hostDonor ? [host] : [])],
        };
        const pluginRegistry = registryFor(nativeRuntime);
        const { params: listParams, loadGatewayModelCatalogSnapshot } = preparePicker(
          cfg,
          snapshot,
          { pluginRegistry },
          provider,
        );
        const prepared = await prepareModelsListResult(listParams);
        const row = prepared.read().models.find((entry) => entry.id === "model");
        expect(row).toMatchObject({
          id: "model",
          provider,
          agentRuntime: { id: nativeRuntime },
          contextWindow: 128_000,
        });
        expect(row?.runtimeChoices).toHaveLength(1);
        const choice = row?.runtimeChoices?.[0];
        expect(choice).toMatchObject({ agentRuntime: { id: "openclaw" }, available: true });
        if (hostDonor) {
          expect(choice).toMatchObject({
            contextWindow: 32_000,
            reasoning: false,
            input: ["text"],
            thinkingLevels: [
              { id: "off", label: "off" },
              { id: "ultra", label: "ultra" },
            ],
          });
        } else {
          expectMissing(choice, "contextWindow", "reasoning", "thinkingLevels", "input");
        }
        expectMissing(choice, "contextWindows", "contextWindowDefault");
        expect(row).not.toHaveProperty("manualSelectionAllowed");
        expect(choice).not.toHaveProperty("manualSelectionAllowed");
        const scoped = await prepareModelsListResult({
          ...listParams,
          includeManualSelection: true,
        });
        const scopedRow = scoped.read().models.find((entry) => entry.id === "model");
        expect(scopedRow).toMatchObject({ manualSelectionAllowed: false });
        expect(scopedRow?.runtimeChoices?.[0]).toMatchObject({
          agentRuntime: { id: "openclaw" },
          available: true,
          manualSelectionAllowed: false,
        });
        expect(Value.Check(ModelChoiceSchema, scopedRow)).toBe(true);
        expect(loadGatewayModelCatalogSnapshot).not.toHaveBeenCalled();
      },
      { agentEnv: "main" },
    );
  },
);

it.each(["alternatives", "base-only", "matching-base"] as const)(
  "projects global Settings harness readiness separately from the credential agent (%s)",
  async (scenario) => {
    await withModelsListState(
      async (state) => {
        const provider = "openai";
        const id = "gpt-5.6-sol";
        const ref = `${provider}/${id}`;
        const hasAlternatives = scenario === "alternatives";
        const scopedRuntime = scenario === "matching-base" ? "openclaw" : "codex";
        const cfg = pickerConfig(
          state.workspaceDir,
          ref,
          "openclaw",
          hasAlternatives ? ["codex"] : [],
        );
        cfg.agents!.entries = {
          main: {
            models: {
              [ref]: { agentRuntime: { id: scopedRuntime }, pickerRuntimes: ["agentsapi"] },
            },
          },
        };
        const base = modelEntry(provider, { id });
        const native = nativeModel(base, "codex", "large");
        const { params } = preparePicker(
          cfg,
          { entries: [base], routeVariants: [base, native] },
          {
            pluginRegistry: registryFor("codex", {
              authBootstrap: "harness",
              loadModelCatalog: async () => [native],
              readModelCatalogReadiness: () =>
                hasAlternatives ? { accountType: "chatgpt" } : undefined,
            }),
          },
          provider,
        );
        const configured = (await prepareModelsListResult(params)).read();
        const row = configured.models.find((model) => model.id === id);
        expect(row).toMatchObject({ agentRuntime: { id: scopedRuntime } });
        if (scenario === "matching-base") {
          expect(row).toMatchObject({ available: true });
          expect(row).not.toHaveProperty("defaultModelRuntimes");
        } else {
          expect(row?.defaultModelRuntimes).toMatchObject({
            base: { agentRuntime: { id: "openclaw" }, available: true },
            alternatives: hasAlternatives
              ? [{ agentRuntime: { id: "codex" }, available: true }]
              : [],
          });
        }
        expect(row?.runtimeChoices?.map(({ agentRuntime }) => agentRuntime.id)).toEqual([
          "agentsapi",
        ]);
        expect(Value.Check(ModelChoiceSchema, row)).toBe(true);

        const ordinary = (
          await prepareModelsListResult({
            ...params,
            params: { ...params.params, includeDefaultModels: false },
          })
        ).read();
        expect(ordinary.models.find((model) => model.id === id)).toMatchObject({
          agentRuntime: { id: scopedRuntime },
          runtimeChoices: [{ agentRuntime: { id: "agentsapi" } }],
        });
        expect(ordinary.models.find((model) => model.id === id)).not.toHaveProperty(
          "defaultModelRuntimes",
        );
      },
      { agentEnv: "main" },
    );
  },
);

it.each([
  ["openai", "codex", "codex", "ready"],
  ["openai", "agentsapi", undefined, "ready"],
  ["openai", "codex", undefined, "missing"],
  ["openai", "codex", undefined, "throws"],
  ["picker-fixture", "codex", undefined, "ready"],
] as const)(
  "keeps %s/%s capabilities with session runtime %s and readiness %s",
  async (provider, runtime, runtimeOverride, initialReadiness) => {
    await withModelsListState(
      async (state) => {
        const model = "gpt-5.6-sol";
        const selectable = provider === "openai";
        const cfg = pickerConfig(state.workspaceDir, `${provider}/${model}`, "openclaw", [
          "openclaw",
          runtime,
          runtime,
          "missing-runtime",
        ]);
        const base = modelEntry(provider, { id: model });
        const native: ModelCatalogEntry = {
          ...nativeModel(base, runtime, "large"),
          contextTokens: 96_000,
          compat: {
            supportsTools: true,
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["low", "high"],
          },
          thinkingLevelMap: { off: null, low: "low", high: "high" },
        };
        const snapshot: ModelCatalogSnapshot = {
          entries: [base],
          routeVariants: [base, native],
        };
        let readiness = initialReadiness;
        const loadModelCatalog = vi.fn(async () => [native]);
        const pluginRegistry = registryFor(runtime, {
          workspaceEnvironment:
            runtime === "agentsapi"
              ? { kind: "provider-hosted", label: "Hosted fixture" }
              : undefined,
          authBootstrap: "harness",
          loadModelCatalog,
          readModelCatalogReadiness: () => {
            if (readiness === "throws") {
              throw new Error("Native catalog observation failed");
            }
            return readiness === "ready" ? { accountType: "chatgpt" } : undefined;
          },
        });
        const { params, loadGatewayModelCatalogSnapshot } = preparePicker(cfg, snapshot, {
          pluginRegistry,
          ...(runtimeOverride ? { runtimeOverride, profileProvider: provider } : {}),
        });
        const prepared = await prepareModelsListResult(params);
        const rows = prepared.read().models;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          provider,
          id: model,
          name: "Shared Model",
          agentRuntime: { id: "openclaw" },
        });
        expect(rows[0]?.runtimeChoices?.map((choice) => choice.agentRuntime.id)).toEqual([
          runtime,
          "missing-runtime",
        ]);
        const nativeChoice = rows[0]?.runtimeChoices?.[0];
        if (runtime === "agentsapi") {
          expect(nativeChoice?.agentRuntime).toMatchObject({
            workspaceEnvironment: { kind: "provider-hosted", label: "Hosted fixture" },
            cloudPlacementSupported: false,
            devicePlacementSupported: false,
          });
        }
        if (selectable && initialReadiness === "ready") {
          expect(nativeChoice).toMatchObject({
            agentRuntime: { id: runtime },
            available: true,
            reasoning: true,
            contextWindow: 128_000,
            contextTokens: 96_000,
            contextWindows: [{ id: "large", label: "Large", contextWindow: 128_000 }],
            contextWindowDefault: "large",
            supportsTools: true,
            input: ["text", "image"],
          });
          const thinkingIds = nativeChoice?.thinkingLevels?.map(({ id }) => id);
          expect(thinkingIds).toEqual(expect.arrayContaining(["low", "high"]));
          expect(thinkingIds).not.toContain("off");
        } else {
          expect(nativeChoice).toMatchObject({ agentRuntime: { id: runtime } });
          expectUnavailable(nativeChoice, selectable);
          expectMissing(nativeChoice, "contextWindow", "thinkingLevels");
        }
        expect(rows[0]?.runtimeChoices?.[1]).toMatchObject({
          available: false,
          unavailableReason: "unsupported-runtime",
        });
        expectMissing(rows[0]?.runtimeChoices?.[1], "contextWindow", "thinkingLevels");
        expect(Value.Check(ModelChoiceSchema, rows[0])).toBe(true);
        readiness = "missing";
        const revokedChoice = prepared.read().models[0]?.runtimeChoices?.[0];
        expectUnavailable(revokedChoice, selectable);
        readiness = "ready";
        const recoveredChoice = prepared.read().models[0]?.runtimeChoices?.[0];
        expect(recoveredChoice?.available).toBe(selectable);
        if (selectable) {
          expect(recoveredChoice).toMatchObject({ contextWindow: 128_000, reasoning: true });
        }
        expect(loadModelCatalog).not.toHaveBeenCalled();
        expect(loadGatewayModelCatalogSnapshot).not.toHaveBeenCalled();
        expect(cfg.agents?.defaults?.models?.[`${provider}/${model}`]?.agentRuntime?.id).toBe(
          "openclaw",
        );
      },
      { agentEnv: "main", env: WITHOUT_OPENAI_ENV_AUTH },
    );
  },
);

function slicedPicker(workspace: string, observe: (rows: number) => void, isCurrent = () => true) {
  const provider = "openai";
  const entries = Array.from({ length: 20 }, (_, i) => modelEntry(provider, { id: `row-${i}` }));
  const allow = [`${provider}/*`];
  const cfg = pickerConfig(workspace, `${provider}/row-0`, "openclaw", [], { allow });
  const models = entries.map(({ id, name }) => configuredModel(id, name));
  cfg.models = { providers: { [provider]: { baseUrl: "http://127.0.0.1:9/v1", models } } };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const seen = new Set<string>();
  const routeResolverFactory =
    () =>
    ({ modelId }: { modelId?: string }) => {
      if (modelId?.startsWith("row-") && !seen.has(modelId)) {
        seen.add(modelId);
        observe(seen.size);
        Atomics.wait(pause, 0, 0, 2);
      }
      return null;
    };
  const snapshot = { entries, routeVariants: entries };
  const { params } = preparePicker(cfg, snapshot, { routeResolverFactory, isCurrent });
  const request = { ...params.params, view: "configured" as const, includeDefaultModels: false };
  return { ...params, routeResolverFactory, params: request };
}

describe("cooperative models list preparation regressions", () => {
  it.each(["provider-config", "configured"] as const)("yields and retires %s", async (view) =>
    withModelsListState(
      async ({ workspaceDir }) => {
        let ticks = 0;
        const observe = vi.fn((count: number) => {
          if (count === 1) {
            setImmediate(() => {
              ticks++;
              setImmediate(() => ticks++);
            });
          }
        });
        const input = slicedPicker(workspaceDir, observe, () => ticks < 2);
        const pending = buildModelsListResult({ ...input, params: { ...input.params, view } });
        await expect(pending).rejects.toBeInstanceOf(
          PreparedModelRuntimePublicationSupersededError,
        );
        await expect(pending).rejects.toThrow(
          "Model catalog changed while preparing this result. Retry the request.",
        );
        expect(ticks).toBe(2);
        expect(observe.mock.calls.length).toBeLessThan(20);
      },
      { agentEnv: "main" },
    ),
  );
  it("lets other work run before the policy and before the reply", async () =>
    withModelsListState(
      async ({ workspaceDir }) => {
        let turns = 0;
        let timer = setImmediate(function tick() {
          turns++;
          timer = setImmediate(tick);
        });
        onTestFinished(() => clearImmediate(timer));
        const at: number[] = [];
        const createPolicy = visibilityPolicy.createModelVisibilityPolicy;
        using policy = vi
          .spyOn(visibilityPolicy, "createModelVisibilityPolicy")
          .mockImplementation((params) => {
            at.push(turns);
            return createPolicy(params);
          });
        const input = slicedPicker(workspaceDir, (count) => {
          if (count === 20) {
            at.push(turns);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
          }
        });
        await import("../../plugins/manifest-model-suppression.js");
        turns = 0;
        await buildModelsListResult(input);
        at.push(turns);
        expect(policy).toHaveBeenCalledOnce();
        const [beforePolicy, lastRow, reply] = at;
        expect(beforePolicy).toBeGreaterThan(0);
        expect(reply).toBeGreaterThan(lastRow!);
      },
      { agentEnv: "main" },
    ));
});
describe("cooperative models list preparation compatibility invariants", () => {
  it.each(["withCurrent", "assertCurrent", "draft"])("preserves admission (%s)", async (kind) =>
    withModelsListState(
      async ({ workspaceDir }) => {
        const assertCurrent = vi.fn();
        const observe = vi.fn(() => assertCurrent.mock.calls.length);
        const input = slicedPicker(workspaceDir, observe);
        const withCurrent = async <T>(read: () => T): Promise<Awaited<T>> => {
          const result = read();
          expect(observe.mock.calls.length === 0 || observe.mock.calls.length >= 20).toBe(true);
          return await result;
        };
        const draftAccountSelection = {
          owner: "fixture",
          authProfileId: "openai:draft",
          assertCurrent,
        };
        const authority = {
          withCurrent: { preparationAuthority: { withCurrent } },
          assertCurrent: { preparationAuthority: { assertCurrent } },
          draft: { readScope: { agentId: "main", withCurrent, draftAccountSelection } },
        }[kind];
        await buildModelsListResult({ ...input, ...authority });
        expect(new Set(observe.mock.results.map(({ value }) => value)).size).toBe(1);
        expect(observe.mock.results[0]?.value).toBeGreaterThanOrEqual(
          kind === "withCurrent" ? 0 : 1,
        );
      },
      { agentEnv: "main" },
    ),
  );
});
