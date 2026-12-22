import { describe, expect, it, vi } from "vitest";
import { createPluginMetadataSnapshot } from "../config/plugin-auto-enable.test-helpers.js";
import type { Model } from "../llm/types.js";
import { createEmptyPreparedModelRuntimeFixture } from "./embedded-agent-runner/model.fixture.test-support.js";
import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  bindPreparedModelRuntimeAuth,
  getPreparedModelRuntimeAuthStore,
} from "./prepared-model-runtime-auth.js";
import {
  capturePreparedModelRuntimeCatalog,
  readCapturedPreparedModelRuntimeCatalog,
} from "./prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import { ModelRegistry } from "./sessions/model-registry.js";

function fixture(inference?: ModelCatalogEntry["inference"]) {
  const config = {};
  const metadataSnapshot = createPluginMetadataSnapshot({
    config,
    manifestRegistry: { plugins: [], diagnostics: [] },
  });
  const model: Model<"openai-responses"> = {
    id: "first",
    name: "First",
    provider: "synthetic",
    api: "openai-responses",
    baseUrl: "https://synthetic.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 8192,
    maxTokens: 1024,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  let models = new Map<string, readonly Model[]>([[model.provider, [model]]]);
  let catalog: ModelCatalogSnapshot = {
    entries: [inference ? { ...model, inference } : model],
    routeVariants: [],
  };
  const template = ModelRegistry.create(AuthStorage.inMemory(), "unused:models.json", {
    config,
    modelsJsonContents: null,
    includePluginCatalogs: false,
    pluginMetadataSnapshot: metadataSnapshot,
  });
  const createStores = vi.fn(
    (
      publishedModels?: ReadonlyMap<string, readonly Model[]>,
      selectedModel?: { provider: string; modelId: string },
    ) => {
      const authStorage = AuthStorage.inMemory();
      return {
        authStorage,
        modelRegistry: template.fork(authStorage, publishedModels, selectedModel),
      };
    },
  );
  const source: PreparedModelRuntimeSnapshot = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir: "unused:agent",
      config,
      metadataSnapshot,
      createStores,
    }),
    modelCatalog: catalog,
    readPublishedModels: () => models,
    readFullModelCatalog: () => catalog,
  };
  return {
    source,
    model,
    createStores,
    capture: () => capturePreparedModelRuntimeCatalog(source, source),
    replaceModels: (next: readonly Model[]) => {
      models = new Map(next.length ? [[model.provider, next]] : []);
    },
    replaceCatalog: (next: ModelCatalogSnapshot) => {
      catalog = next;
    },
  };
}

describe("captured model catalog generations", () => {
  const resolve = (snapshot: PreparedModelRuntimeSnapshot) =>
    resolveModelAsync("synthetic", "first", snapshot.agentDir, snapshot.config, {
      ...snapshot.createStores(),
      preparedModelRuntime: snapshot,
      skipAgentDiscovery: true,
    });

  it("only fills missing totals for the admitted route and keeps each generation pinned", async () => {
    const f = fixture();
    const absent = f.capture();
    const tiny = { ...f.model, parameterCount: 500_000_000 };
    const large = { ...f.model, parameterCount: 70_000_000_000 };
    f.replaceCatalog({ entries: [tiny], routeVariants: [] });
    const first = f.capture();
    expect(first.routeModelResolutionMemo).toBe(f.capture().routeModelResolutionMemo);
    f.replaceCatalog({
      entries: [{ ...tiny, baseUrl: "https://other.invalid" }],
      routeVariants: [large],
    });
    const second = f.capture();
    expect(second.routeModelResolutionMemo).not.toBe(first.routeModelResolutionMemo);
    expect((await resolve(second)).model?.parameterCount).toBe(70_000_000_000);
    expect((await resolve(first)).model?.parameterCount).toBe(500_000_000);
    expect((await resolve(absent)).model?.parameterCount).toBeUndefined();
    f.replaceModels([tiny]);
    expect((await resolve(f.capture())).model?.parameterCount).toBe(500_000_000);
    expect(f.model.parameterCount).toBeUndefined();
  });

  it("partitions catalog-only route memos without a published registry", () => {
    const f = fixture();
    f.replaceModels([]);
    const first = f.capture();
    f.replaceCatalog({ entries: [{ ...f.model, parameterCount: 500_000_000 }], routeVariants: [] });
    const second = f.capture();
    expect(second.routeModelResolutionMemo).toBeDefined();
    expect(second.routeModelResolutionMemo).not.toBe(first.routeModelResolutionMemo);
    expect(f.capture().routeModelResolutionMemo).toBe(second.routeModelResolutionMemo);
  });

  it("retains withdrawn chat support when a run adds prompt-project facts", async () => {
    const f = fixture();
    f.replaceCatalog({
      entries: [{ ...f.model, inference: { chat: false } }],
      routeVariants: [],
    });
    const snapshot = { ...f.capture(), activeProjectKeys: ["synthetic-project"] };
    await expect(
      resolveModelAsync("synthetic", "first", snapshot.agentDir, snapshot.config, {
        ...snapshot.createStores(),
        preparedModelRuntime: snapshot,
        skipAgentDiscovery: true,
      }),
    ).rejects.toMatchObject({
      code: "model_chat_unsupported",
      message: "This model doesn't support chat; pick another model.",
    });
  });

  it("resolves newly granted API chat from the admitted catalog without changing older admissions", async () => {
    const f = fixture({ chat: false });
    const denied = f.capture();
    f.replaceCatalog({
      entries: [{ ...f.model, inference: { chat: true } }],
      routeVariants: [],
    });
    const granted = f.capture();
    await expect(resolve(denied)).rejects.toMatchObject({
      reason: "format",
      code: "model_chat_unsupported",
      message: "This model doesn't support chat; pick another model.",
    });
    expect(await resolve(granted)).toMatchObject({
      model: { provider: "synthetic", id: "first", api: "openai-responses" },
    });
    await expect(resolve(denied)).rejects.toMatchObject({
      reason: "format",
      code: "model_chat_unsupported",
      message: "This model doesn't support chat; pick another model.",
    });
  });

  it.each([
    {
      name: "another endpoint",
      route: { baseUrl: "https://other.invalid", inference: { chat: true } },
    },
    { name: "another API", route: { api: "openai-completions", inference: { chat: true } } },
    { name: "missing inference metadata", route: {} },
  ] satisfies { name: string; route: Partial<ModelCatalogEntry> }[])(
    "does not replace typed-only support with $name",
    async ({ route }) => {
      const f = fixture({ chat: false });
      f.replaceCatalog({ entries: [{ ...f.model, ...route }], routeVariants: [] });
      const snapshot = f.capture();
      const result = resolveModelAsync("synthetic", "first", snapshot.agentDir, snapshot.config, {
        ...snapshot.createStores(),
        preparedModelRuntime: snapshot,
        skipAgentDiscovery: true,
      });
      await expect(result).rejects.toMatchObject({
        code: "model_chat_unsupported",
        reason: "format",
      });
    },
  );

  it("materializes only requested runtime stores while isolating each run", () => {
    const f = fixture();
    const first = f.capture();
    const second = f.capture();
    expect(f.createStores).not.toHaveBeenCalled();
    const selection = { provider: "synthetic", modelId: "first" };
    const a = first.createStores(undefined, selection);
    const b = second.createStores(undefined, selection);
    const selected = a.modelRegistry.find("synthetic", "first")!;
    selected.cost.input = 999;
    selected.input.push("image");
    a.authStorage.setRuntimeApiKey("synthetic", "synthetic-runtime-credential");
    for (const stores of [b, f.capture().createStores()]) {
      expect(stores.modelRegistry.find("synthetic", "first")).toMatchObject({
        input: ["text"],
        cost: { input: 1 },
      });
      expect(stores.authStorage.hasAuth("synthetic")).toBe(false);
    }
    expect(f.model.cost.input).toBe(1);
    expect(f.createStores).toHaveBeenCalledTimes(3);
  });

  it("recaptures refreshed setup models without changing the original admission", () => {
    const f = fixture();
    const admitted = f.capture();
    const ready = { ...f.model, id: "ready" };
    f.replaceModels([ready]);
    f.replaceCatalog({ entries: [ready], routeVariants: [] });
    const setup = capturePreparedModelRuntimeCatalog(admitted, admitted);
    expect(setup.createStores().modelRegistry.find("synthetic", "ready")).toBeDefined();
    expect(admitted.createStores().modelRegistry.find("synthetic", "ready")).toBeUndefined();
    f.replaceModels([]);
    f.replaceCatalog({ entries: [], routeVariants: [] });
    const empty = capturePreparedModelRuntimeCatalog(setup, setup);
    expect(empty.createStores().modelRegistry.getAll()).toEqual([]);
    expect(setup.createStores().modelRegistry.find("synthetic", "ready")).toBeDefined();
  });

  it("keeps admitted catalogs across replacement and empty inventory generations", () => {
    const f = fixture();
    const first = f.capture();
    const replacement = { ...f.model, id: "second", name: "Second" };
    f.replaceModels([replacement]);
    const secondCatalog = { entries: [replacement], routeVariants: [] };
    f.replaceCatalog(secondCatalog);
    const second = f.capture();
    f.replaceModels([]);
    const emptyCatalog = { entries: [], routeVariants: [] };
    f.replaceCatalog(emptyCatalog);
    const empty = f.capture();
    expect(
      first
        .createStores(undefined, { provider: "synthetic", modelId: "first" })
        .modelRegistry.find("synthetic", "first"),
    ).toBeDefined();
    const secondRegistry = second.createStores(undefined, {
      provider: "synthetic",
      modelId: "second",
    }).modelRegistry;
    expect(secondRegistry.find("synthetic", "first")).toBeUndefined();
    expect(secondRegistry.find("synthetic", "second")).toBeDefined();
    expect(empty.createStores().modelRegistry.getAll()).toEqual([]);
    expect(readCapturedPreparedModelRuntimeCatalog(first)?.entries).toEqual([f.model]);
    expect(readCapturedPreparedModelRuntimeCatalog(second)).toBe(secondCatalog);
    expect(readCapturedPreparedModelRuntimeCatalog(empty)).toBe(emptyCatalog);
  });

  it("captures new passive facts and per-admission auth bindings without changing older admissions", () => {
    const f = fixture();
    const originalAuth = { version: 1, profiles: {} };
    const refreshedAuth = { version: 1, profiles: {} };
    bindPreparedModelRuntimeAuth(f.source, { store: originalAuth });
    const first = f.capture();
    bindPreparedModelRuntimeAuth(f.source, { store: refreshedAuth });
    const next = f.capture();
    expect(getPreparedModelRuntimeAuthStore(first)).toBe(originalAuth);
    expect(getPreparedModelRuntimeAuthStore(next)).toBe(refreshedAuth);
    const updatedCatalog = { entries: [{ ...f.model, reasoning: true }], routeVariants: [] };
    f.replaceCatalog(updatedCatalog);
    const updated = f.capture();
    expect(readCapturedPreparedModelRuntimeCatalog(updated)).toBe(updatedCatalog);
    expect(readCapturedPreparedModelRuntimeCatalog(first)?.entries[0]?.reasoning).toBe(false);
    const otherOwner = { ...f.source };
    const other = capturePreparedModelRuntimeCatalog(otherOwner, otherOwner);
    expect(f.createStores).not.toHaveBeenCalled();
    expect(other.createStores().modelRegistry.find("synthetic", "first")).toEqual(f.model);
    expect(f.createStores).toHaveBeenCalledTimes(1);
  });
});
