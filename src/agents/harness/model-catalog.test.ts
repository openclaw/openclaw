import { describe, expect, it, vi } from "vitest";
import { resolveThinkingSelectionForModel } from "../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { hasProfileDefaultOrigin } from "../../plugins/provider-manifest-defaults.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { enrichHarnessRows } from "../model-catalog-entry.js";
import { harnessRegistry } from "../model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../model-catalog.types.js";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../model-profile-thinking.test-support.js";
import { mergePreparedNativeCatalog } from "../prepared-model-runtime.catalog-publication.js";
import {
  augmentModelCatalogWithAgentHarness,
  augmentPreparedModelCatalogWithAgentHarness,
  isPreparedNativeModelCatalogReady,
} from "./model-catalog.js";
import type { AgentHarness } from "./types.js";

function row(id: string, fields: Partial<ModelCatalogEntry>): ModelCatalogEntry {
  return { provider: "fixture", id, name: id, ...fields };
}
const catalog = (entries: ModelCatalogEntry[]): ModelCatalogSnapshot => ({
  entries,
  routeVariants: entries,
});

const cfg = {
  agents: {
    defaults: { model: { primary: "openai/gpt-5.6-sol" } },
    entries: {
      main: {
        models: { "openai/gpt-5.6-sol": { agentRuntime: { id: "codex" } } },
      },
    },
  },
} as OpenClawConfig;

const apiModel: ModelCatalogEntry = {
  provider: "openai",
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol (API)",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
};
const nativeRoute = {
  provider: "openai",
  api: "openai-chatgpt-responses" as const,
  baseUrl: "https://chatgpt.com/backend-api/codex",
};
const standardEfforts = ["low", "medium", "high", "xhigh", "max"];
const reasoningCompat = (efforts = standardEfforts) => ({
  supportsReasoningEffort: true,
  supportedReasoningEfforts: [...efforts],
});
const snapshot: ModelCatalogSnapshot = {
  entries: [{ ...apiModel, compat: reasoningCompat() }],
  routeVariants: [apiModel],
  staticEntries: [
    {
      ...nativeRoute,
      id: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      contextWindow: 1_050_000,
      reasoning: true,
      params: { providerFact: "kept", codexAppServerRuntimeModel: "stale-runtime" },
      compat: {
        ...reasoningCompat(),
        supportsTools: false,
      },
    },
    {
      ...nativeRoute,
      id: "gpt-5.6-terra",
      name: "GPT-5.6 Terra",
      reasoning: true,
      compat: reasoningCompat([...standardEfforts, "ultra"]),
    },
    row("provider-empty-reasoner", {
      provider: "openai",
      compat: { supportedReasoningEfforts: [] },
    }),
  ],
};

function catalogRegistry(
  loaders: Record<string, NonNullable<AgentHarness["loadModelCatalog"]>>,
  extra: Partial<AgentHarness> = {},
) {
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses = Object.entries(loaders).flatMap(
    ([id, loadModelCatalog]) => harnessRegistry(id, { loadModelCatalog, ...extra }).agentHarnesses,
  );
  return registry;
}
const registryWithCatalog = (load: () => Promise<readonly ModelCatalogEntry[]>) =>
  catalogRegistry({ codex: load });
const pickerInput = (config: OpenClawConfig) => ({
  config,
  agentId: "main",
  agentDir: "/tmp/picker-agent",
  workspaceDir: "/tmp/picker-workspace",
});
const modelInput = {
  cfg,
  agentId: "main",
  agentDir: "/tmp/main-agent",
  workspaceDir: "/tmp/workspace",
  defaultModel: "openai/gpt-5.6-sol",
};
function pickerConfig(
  runtime: string,
  name = "model",
  extraModels = {},
  runtimes = ["native-two"],
): OpenClawConfig {
  return {
    agents: {
      defaults: {
        model: `fixture/${name}`,
        models: {
          [`fixture/${name}`]: { agentRuntime: { id: runtime }, pickerRuntimes: runtimes },
          ...extraModels,
        },
      },
    },
  };
}
function sharedRuntimes(snapshotToInspect: ModelCatalogSnapshot) {
  return snapshotToInspect.routeVariants
    .filter((entry) => entry.provider === "fixture" && entry.id === "shared")
    .map((entry) => entry.nativeRuntime)
    .toSorted((a, b) => (a ?? "").localeCompare(b ?? ""));
}

describe("agent harness model catalog", () => {
  it.each(["model", "Native model"])(
    "does not donate a profile default to the native row named %s",
    (name) => {
      const donor = prepareProfileOwnedThinkingRow();
      const native: ModelCatalogEntry = {
        provider: donor.provider,
        id: donor.id,
        name,
        nativeRuntime: "codex",
        reasoning: true,
        compat: { defaultThinkingLevel: "low", thinkingLevels: ["low", "medium"] },
      };
      const [enriched] = enrichHarnessRows([native], catalog([donor]));
      expect(hasProfileDefaultOrigin(donor.compat)).toBe(true);
      expect(hasProfileDefaultOrigin(enriched?.compat)).toBe(false);
      expect(enriched?.compat).toBe(native.compat);
      expect(
        resolveThinkingSelectionForModel({
          provider: donor.provider,
          model: donor.id,
          agentRuntime: "codex",
          catalog: [enriched!],
          preparedModelProfile: prepareThinkingProfileFixture({
            provider: donor.provider,
            modelId: donor.id,
            wireModelId: donor.id,
            runtime: "codex",
            level: "high",
          }),
        }),
      ).toEqual({ requestedLevel: "low", level: "low", supported: true });
    },
  );

  it("passes the selected provider scope without restricting picker enumeration", async () => {
    const load = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async () => []);
    const input = pickerInput(pickerConfig("native-one"));
    const registry = catalogRegistry({ "native-one": load });
    await augmentPreparedModelCatalogWithAgentHarness({
      input,
      snapshot: catalog([]),
      pluginRegistry: registry,
      nativeSelection: { provider: "custom", modelId: "model", runtime: "native-one" },
    });
    expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ providerIds: ["custom"] }));
    await augmentPreparedModelCatalogWithAgentHarness({
      input,
      snapshot: catalog([]),
      pluginRegistry: registry,
    });
    expect(load.mock.lastCall?.[0]).not.toHaveProperty("providerIds");
  });

  it.each([{ providerIds: undefined }, { providerIds: [] }])(
    "enumerates unconfigured picker runtimes only for an unscoped request ($providerIds)",
    async ({ providerIds }) => {
      const load = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async () => []);
      await augmentPreparedModelCatalogWithAgentHarness({
        input: pickerInput(pickerConfig("openclaw", "model", {}, [])),
        snapshot: catalog([]),
        pluginRegistry: catalogRegistry({ "native-one": load }),
        providerIds,
      });
      expect(load).toHaveBeenCalledTimes(providerIds === undefined ? 1 : 0);
    },
  );

  it.each([false, true])(
    "uses catalog ownership for cross-provider refresh (declared: %s)",
    async (declared) => {
      const load = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async () => [
        { provider: "github-copilot", id: "fusion", name: "Fusion", nativeRuntime: "native-one" },
      ]);
      const result = await augmentPreparedModelCatalogWithAgentHarness({
        input: pickerInput(pickerConfig("native-one")),
        snapshot: catalog([]),
        pluginRegistry: catalogRegistry(
          { "native-one": load },
          declared ? { modelCatalogProviderIds: ["github-copilot"] } : {},
        ),
        providerIds: ["github-copilot"],
        includesProvider: (provider) => provider === "github-copilot",
      });
      expect(load).toHaveBeenCalledTimes(declared ? 1 : 0);
      if (declared) {
        expect(load).toHaveBeenCalledWith(
          expect.objectContaining({ providerIds: ["github-copilot"] }),
        );
        expect(result.entries).toEqual([
          expect.objectContaining({ provider: "github-copilot", id: "fusion" }),
        ]);
      } else {
        expect(result.entries).toEqual([]);
      }
    },
  );

  it.each([
    { baseRuntime: "openclaw", agentRuntime: undefined, observedRuntime: undefined },
    { baseRuntime: "native-one", agentRuntime: undefined, observedRuntime: "native-one" },
    { baseRuntime: "openclaw", agentRuntime: "native-one", observedRuntime: "native-one" },
    { baseRuntime: "native-one", agentRuntime: "openclaw", observedRuntime: undefined },
  ])(
    "observes only the selected runtime with configured=$baseRuntime selected=$agentRuntime",
    async ({ baseRuntime, agentRuntime, observedRuntime }) => {
      const config = pickerConfig(baseRuntime);
      const host = row("model", { name: "Host model", reasoning: true });
      const initial = catalog([host]);
      const loadOne = vi.fn(async () => [{ ...host, nativeRuntime: "native-one" }]);
      const loadTwo = vi.fn(async () => [{ ...host, nativeRuntime: "native-two" }]);
      const registry = catalogRegistry({ "native-one": loadOne, "native-two": loadTwo });
      const result = await augmentModelCatalogWithAgentHarness({
        cfg: config,
        agentId: "main",
        agentDir: "/tmp/picker-agent",
        workspaceDir: "/tmp/picker-workspace",
        defaultProvider: "fixture",
        defaultModel: "fixture/model",
        agentRuntime,
        snapshot: initial,
        pluginRegistry: registry,
      });
      expect(loadOne).toHaveBeenCalledTimes(observedRuntime === "native-one" ? 1 : 0);
      expect(loadTwo).toHaveBeenCalledTimes(observedRuntime === "native-two" ? 1 : 0);
      expect(result.entries[0]?.nativeRuntime).toBe(observedRuntime);
    },
  );

  it("retains successful default acquisition when an alternative fails", async () => {
    const config = pickerConfig("native-one");
    const initial = catalog([]);
    const observed = row("model", { name: "Observed model", nativeRuntime: "native-one" });
    const failure = new Error("Alternative catalog is unavailable");
    const successfulLoad = vi.fn(async () => [observed]);
    const failedLoad = vi.fn(async () => {
      throw failure;
    });
    const registry = catalogRegistry({ "native-one": successfulLoad, "native-two": failedLoad });
    const onError = vi.fn();
    const onDiscoveryCompleted = vi.fn();
    const result = await augmentPreparedModelCatalogWithAgentHarness({
      input: pickerInput(config),
      snapshot: initial,
      pluginRegistry: registry,
      onError,
      onDiscoveryCompleted,
    });
    expect(successfulLoad).toHaveBeenCalledOnce();
    expect(failedLoad).toHaveBeenCalledOnce();
    expect([result.entries, result.routeVariants]).toEqual([[observed], [observed]]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure, ["fixture"]);
    expect(onDiscoveryCompleted).toHaveBeenCalledExactlyOnceWith([observed]);
  });

  it.each([false, true])(
    "acquires picker runtimes once and preserves their refresh ownership (provider scoped: %s)",
    async (providerScoped) => {
      const config = pickerConfig(
        "openclaw",
        "shared",
        {
          "fixture/second": { pickerRuntimes: ["native-one", "native-two"] },
          "other/third": { pickerRuntimes: ["native-one"] },
        },
        ["native-one", "native-two"],
      );
      const host = row("shared", { name: "Host model", reasoning: false });
      const foreign = row("foreign", {
        provider: "other",
        name: "Foreign model",
        nativeRuntime: "native-two",
      });
      const initial = catalog([host, foreign]);
      const first = row("shared", { name: "Native one", nativeRuntime: "native-one" });
      const second: ModelCatalogEntry = {
        ...first,
        name: "Native two",
        nativeRuntime: "native-two",
      };
      const stale: ModelCatalogEntry = { ...first, id: "retired" };
      const other: ModelCatalogEntry = { ...first, provider: "other", id: "third" };
      const loadOne = vi.fn(async () => [first, stale, other]);
      const loadTwo = vi.fn(async () => [second]);
      const registry = catalogRegistry({ "native-one": loadOne, "native-two": loadTwo });
      const onDiscoveryStarted = vi.fn();
      const onDiscoveryCompleted = vi.fn();
      const params = {
        input: pickerInput(config),
        pluginRegistry: registry,
        onDiscoveryStarted,
        onDiscoveryCompleted,
        ...(providerScoped
          ? { includesProvider: (provider: string) => provider === "fixture" }
          : {}),
      };
      const discovered = await augmentPreparedModelCatalogWithAgentHarness({
        ...params,
        snapshot: initial,
      });
      expect(loadOne).toHaveBeenCalledOnce();
      expect(loadTwo).toHaveBeenCalledOnce();
      expect(
        discovered.entries.find((entry) => entry.provider === "fixture" && entry.id === "shared"),
      ).toEqual(host);
      expect(sharedRuntimes(discovered)).toEqual(["native-one", "native-two", undefined]);
      const published = mergePreparedNativeCatalog(discovered, initial);
      expect(sharedRuntimes(published)).toEqual(["native-one", "native-two", undefined]);
      expect(onDiscoveryCompleted).toHaveBeenCalledExactlyOnceWith(
        providerScoped ? [first, stale, second] : [first, stale, other, second],
      );
      expect(
        onDiscoveryStarted.mock.calls
          .map(([provider]) => provider)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(providerScoped ? ["fixture", "fixture"] : ["fixture", "fixture", "other"]);
      loadOne.mockResolvedValue([]);
      loadTwo.mockResolvedValue([]);
      const refreshed = await augmentPreparedModelCatalogWithAgentHarness({
        ...params,
        snapshot: discovered,
      });
      expect(refreshed.entries.some((entry) => entry.id === "retired")).toBe(false);
      expect(refreshed.routeVariants.some((entry) => entry.id === "retired")).toBe(false);
      expect(refreshed.entries.some((entry) => entry.id === "foreign")).toBe(providerScoped);
      expect(refreshed.entries.find((entry) => entry.id === "shared")).toEqual(host);
    },
  );

  it("does not infer provider ownership from picker runtimes when replaying a scope", async () => {
    const config = pickerConfig(
      "openclaw",
      "shared",
      { "fixture/shared": { pickerRuntimes: ["native-owner", "native-picker"] } },
      ["native-owner", "native-picker"],
    );
    const native = row("discovered", { nativeRuntime: "native-owner" });
    const loadOwner = vi.fn(async () => [native]);
    const loadPicker = vi.fn(async () => []);
    const registry = catalogRegistry(
      { "native-owner": loadOwner },
      {
        modelCatalogProviderIds: ["fixture"],
      },
    );
    registry.agentHarnesses.push(
      ...catalogRegistry({ "native-picker": loadPicker }).agentHarnesses,
    );
    const params = {
      input: pickerInput(config),
      snapshot: catalog([]),
      pluginRegistry: registry,
      providerIds: ["fixture"],
    };
    await augmentPreparedModelCatalogWithAgentHarness(params);
    expect(loadPicker).toHaveBeenCalledOnce();
    loadOwner.mockClear();
    loadPicker.mockClear();

    const replay = await augmentPreparedModelCatalogWithAgentHarness({
      ...params,
      requireProviderOwnership: true,
    });
    expect(loadOwner).toHaveBeenCalledOnce();
    expect(replay.entries).toContainEqual(expect.objectContaining(native));
    expect(loadPicker).not.toHaveBeenCalled();
  });

  it("does not donate host transport or capabilities to native-owned rows beside host rows", async () => {
    const native = {
      provider: "openai",
      id: "gpt-5.6-sol",
      name: "Native model",
      nativeRuntime: "codex",
      reasoning: true,
    };
    const host = { provider: "openai", id: "gpt-5.6-terra", name: "Host model" };
    const result = await augmentModelCatalogWithAgentHarness({
      ...modelInput,
      defaultProvider: "openai",
      snapshot: catalog([]),
      preparedSnapshot: snapshot,
      pluginRegistry: registryWithCatalog(async () => [native, host]),
    });
    expect(result.entries[0]).toEqual(native);
    expect(result.routeVariants[0]).toEqual(native);
    expect(result.entries[1]).toMatchObject({
      id: "gpt-5.6-terra",
      name: "Host model",
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      reasoning: true,
    });
  });
  it("merges account-scoped harness models into the prepared generation", async () => {
    const loadModelCatalog = vi.fn(async () => [
      {
        ...nativeRoute,
        id: "gpt-5.6-terra",
        name: "GPT-5.6 Terra",
        reasoning: false,
        compat: { supportedReasoningEfforts: [] },
      },
      {
        ...nativeRoute,
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol (account)",
        reasoning: true,
        params: { codexAppServerRuntimeModel: "gpt-5.6-sol-runtime" },
        compat: {
          ...reasoningCompat(["high", "ultra"]),
          supportsTools: true,
        },
      },
      row("custom-reasoner", {
        provider: "openai",
        compat: { supportedReasoningEfforts: ["high"] },
      }),
      row("provider-empty-reasoner", {
        provider: "openai",
        compat: { supportedReasoningEfforts: ["high"] },
      }),
    ]);

    const result = await augmentModelCatalogWithAgentHarness({
      ...modelInput,
      defaultProvider: "anthropic",
      snapshot,
      pluginRegistry: registryWithCatalog(loadModelCatalog),
    });

    expect(result.entries.map((entry) => entry.id)).toEqual([
      "gpt-5.6-terra",
      "gpt-5.6-sol",
      "custom-reasoner",
      "provider-empty-reasoner",
    ]);
    expect(result.entries[0]?.compat?.supportedReasoningEfforts).toEqual([]);
    expect(result.entries[1]).toMatchObject({
      name: "GPT-5.6 Sol (account)",
      contextWindow: 1_050_000,
      params: {
        providerFact: "kept",
        codexAppServerRuntimeModel: "gpt-5.6-sol-runtime",
      },
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        supportsTools: true,
      },
    });
    expect(result.entries[2]?.compat?.supportedReasoningEfforts).toEqual(["high"]);
    expect(result.entries[3]?.compat?.supportedReasoningEfforts).toEqual(["high"]);
    expect(result.routeVariants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "gpt-5.6-sol", api: "openai-chatgpt-responses" }),
        expect.objectContaining({ id: "gpt-5.6-sol", api: "openai-responses" }),
      ]),
    );
    expect(loadModelCatalog).toHaveBeenCalledWith({
      config: cfg,
      agentId: modelInput.agentId,
      agentDir: modelInput.agentDir,
      workspaceDir: modelInput.workspaceDir,
      configuredModelRefs: [
        { provider: "openai", model: "gpt-5.6-sol" },
        { provider: "openai", model: "gpt-5.6-sol" },
      ],
      signal: undefined,
      onSnapshot: expect.any(Function),
    });
  });
});

it("checks resident native readiness with linear catalog work and observes revocation", () => {
  let inspectedRows = 0;
  let ready = true;
  const rows: ModelCatalogEntry[] = Array.from({ length: 240 }, (_, index) => ({
    get provider() {
      inspectedRows++;
      return "fixture";
    },
    id: `model-${index}`,
    name: `Model ${index}`,
    ...(index >= 200 ? { nativeRuntime: "native-test" } : {}),
  }));
  const readModelCatalogReadiness = vi.fn(() =>
    ready ? { accountType: "apiKey" as const } : undefined,
  );
  const pluginRegistry = harnessRegistry("native-test", { readModelCatalogReadiness });
  const params = {
    input: {
      config: cfg,
      agentId: "main",
      agentDir: "/tmp/native-readiness-agent",
      workspaceDir: "/tmp/native-readiness-workspace",
    },
    pluginGeneration: {
      remoteCatalog: null,
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
      pluginRegistry,
      inlineProviderModels: [],
      configuredCatalogEntries: [],
    },
    snapshot: catalog(rows),
    catalogAcquired: true,
  };
  expect(isPreparedNativeModelCatalogReady(params)).toBe(true);
  expect(readModelCatalogReadiness).toHaveBeenCalledTimes(40);
  expect(inspectedRows).toBeLessThan(rows.length * 2);
  ready = false;
  expect(isPreparedNativeModelCatalogReady(params)).toBe(false);
  expect(isPreparedNativeModelCatalogReady({ ...params, catalogAcquired: false })).toBe(false);
  expect(
    isPreparedNativeModelCatalogReady({
      ...params,
      snapshot: {
        ...params.snapshot,
        nativeProviderOutcomes: { "native-test": [{ provider: "fixture", status: "unavailable" }] },
      },
    }),
  ).toBe(true);
  ready = true;
  for (const [modelId, runtime, expected] of [
    ["model-239", "native-test", true],
    ["model-0", "native-test", false],
    ["missing", "native-test", false],
    ["model-239", "other-runtime", false],
  ] as const) {
    expect(
      isPreparedNativeModelCatalogReady({
        ...params,
        selection: { provider: "fixture", modelId, runtime },
      }),
    ).toBe(expected);
  }
});

it("keeps progressive values immutable and closes retained callbacks", async () => {
  const first = row("progressive", { nativeRuntime: "codex", name: "Initial" });
  const next = { ...first, name: "Updated" };
  const emitted =
    createDeferredCore<
      NonNullable<Parameters<NonNullable<AgentHarness["loadModelCatalog"]>>[0]["onSnapshot"]>
    >();
  const release = createDeferredCore();
  const snapshots: ModelCatalogSnapshot[] = [];
  const controller = new AbortController();
  const loading = augmentModelCatalogWithAgentHarness({
    signal: controller.signal,
    ...modelInput,
    defaultProvider: "fixture",
    snapshot: catalog([]),
    pluginRegistry: catalogRegistry({
      codex: async ({ onSnapshot }) => {
        await onSnapshot!([first]);
        emitted.resolve(onSnapshot!);
        await release.promise;
        return [next];
      },
    }),
    onSnapshot: async (observed) => {
      snapshots.push(observed);
    },
  });
  const emit = await emitted.promise;
  await emit([next]);
  expect(snapshots[0]!.entries).toEqual([first]);
  expect(snapshots.at(-1)!.entries).toEqual([next]);
  release.resolve();
  await loading;
  await expect(emit([])).rejects.toThrow("settled");
  controller.abort(new Error("retired"));
  await expect(emit([])).rejects.toThrow("retired");
  expect(snapshots.at(-1)!.entries).toEqual([next]);
});

it("cancellation waits for every launched observation cleanup", async () => {
  const aborted = createDeferredCore();
  const fastStarted = createDeferredCore();
  const slowStarted = createDeferredCore();
  const cleanup = createDeferredCore();
  const controller = new AbortController();
  const cancelled = new Error("catalog observation cancelled");
  const registry = catalogRegistry({
    "native-one": async () => {
      fastStarted.resolve();
      await aborted.promise;
      throw cancelled;
    },
    "native-two": async () => {
      slowStarted.resolve();
      await aborted.promise;
      await cleanup.promise;
      throw cancelled;
    },
  });
  let settled = false;
  const outcome = augmentPreparedModelCatalogWithAgentHarness({
    input: pickerInput(pickerConfig("native-one")),
    snapshot: catalog([]),
    pluginRegistry: registry,
    signal: controller.signal,
  }).then(
    (value) => {
      settled = true;
      return { value };
    },
    (error: unknown) => {
      settled = true;
      return { error };
    },
  );
  try {
    await Promise.all([fastStarted.promise, slowStarted.promise]);
    controller.abort(cancelled);
    aborted.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled, "cancelled acquisition settled before its slow cleanup").toBe(false);
    cleanup.resolve();
    expect(await outcome).toEqual({ error: cancelled });
  } finally {
    controller.abort(cancelled);
    aborted.resolve();
    cleanup.resolve();
    await outcome;
  }
});
