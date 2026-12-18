import type { ModelCatalog } from "@openclaw/model-catalog-core/model-catalog-types";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { overlayCatalogMetadata } from "../agents/model-catalog-metadata.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { prepareThinkingProfileFixture } from "../agents/model-profile-thinking.test-support.js";
import { resolveCatalogOwnedModelCompat } from "../agents/model-thinking-compat.js";
import { createPreparedModelCatalogWorkerInput } from "../agents/prepared-model-catalog-worker.js";
import { catalogAgentFacts } from "../agents/prepared-model-catalog-worker.shared.test-support.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import { planManifestModelCatalogRows } from "../model-catalog/manifest-planner.js";
import { restorePluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import type { ProviderCatalogContext } from "./provider-catalog.types.js";
import { runProviderCatalog, runProviderStaticCatalog } from "./provider-discovery.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultBindings,
  captureProfileDefaultSources,
  copyProfileDefaultOrigin,
  hasProfileDefaultOrigin,
  isCatalogOnlyProfileDefault,
  prepareProviderManifestModelDefaults,
  readProviderManifestModelDefaults,
  restoreProfileDefaultBindings,
} from "./provider-manifest-defaults.js";

vi.mock("./provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./provider-manifest-defaults.generated.js")>()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/model",
      pluginId: "fixture",
      providerCatalogEntry: "provider-discovery.ts",
      packagedProviderCatalogEntry: "./dist/provider-discovery.js",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "high",
    },
    {
      profileId: "fixture/static",
      pluginId: "static-owner",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "low",
    },
  ],
}));

const manifestOnly = {
  pluginId: "static-owner",
  providerCatalogEntry: undefined,
  providerDiscoverySource: undefined,
};

function prepare(
  overrides: Partial<Parameters<typeof prepareProviderManifestModelDefaults>[0]> = {},
) {
  const modelCatalog: ModelCatalog = {
    providers: {
      fixture: {
        api: "openai-completions",
        baseUrl: "https://models.example/v1",
        models: [{ id: "model", contextWindow: 32_768, maxTokens: 8192, reasoning: true }],
      },
    },
  };
  return prepareProviderManifestModelDefaults({
    pluginId: "fixture",
    origin: "bundled",
    providerCatalogEntry: "provider-discovery.ts",
    providerDiscoverySource: "/plugins/fixture/provider-discovery.ts",
    modelCatalog,
    ...overrides,
  });
}

function row(): ModelCatalogEntry {
  const prepared = prepare();
  return planManifestModelCatalogRows({
    registry: {
      plugins: [{ id: "fixture", providers: ["fixture"], modelCatalog: prepared.modelCatalog }],
    },
  }).rows[0]!;
}

function originKeys(compat: ModelCatalogEntry["compat"]) {
  return Object.getOwnPropertySymbols(compat ?? {});
}

describe("manifest profile default source", () => {
  it.each([
    { origin: "global" },
    { pluginId: "external" },
    { providerCatalogEntry: "other-entry.ts" },
    { providerCatalogEntry: "./dist/provider-discovery.js" },
    { providerDiscoverySource: undefined },
    { providerDiscoverySource: "" },
    { providerDiscoverySource: "   " },
  ])("does not mint a source for a different or unadmitted owner: %j", (overrides) => {
    const prepared = prepare(overrides);
    expect(prepared.defaults).toBeUndefined();
    expect(prepared.modelCatalog?.providers?.fixture?.models[0]?.compat).toBeUndefined();
  });

  it("binds only the exact manifest-only provider and model to one source", () => {
    const preview = { id: "model-preview", compat: { defaultThinkingLevel: "high" } };
    const other = { models: [{ id: "model" }] };
    const modelCatalog: ModelCatalog = {
      providers: {
        fixture: {
          models: [
            { id: "model", compat: { defaultThinkingLevel: "low", supportsTools: true } },
            preview,
          ],
        },
        other,
      },
    };
    const prepared = prepare({ ...manifestOnly, modelCatalog });
    const [exact, sibling] = expectDefined(
      prepared.modelCatalog?.providers?.fixture?.models,
      "static models",
    );
    expect(exact?.compat).toMatchObject({ defaultThinkingLevel: "low", supportsTools: true });
    const original = modelCatalog.providers?.fixture?.models[0]?.compat;
    expect(original).toEqual({ defaultThinkingLevel: "low", supportsTools: true });
    expect(captureProfileDefaultSources([original])).toEqual([]);
    expect(sibling).toBe(preview);
    expect(prepared.modelCatalog?.providers?.other).toBe(other);
    expect(structuredClone(prepared.defaults)).toStrictEqual({
      fixture: { models: [{ id: "model", compat: { defaultThinkingLevel: "low" } }] },
    });
    const [source] = captureProfileDefaultSources([exact?.compat]);
    expect(source).toStrictEqual({
      profileId: "fixture/static",
      pluginId: "static-owner",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "low",
    });
    expect(captureProfileDefaultSources([prepared.defaults?.fixture?.models[0]?.compat])[0]).toBe(
      source,
    );
    expect(captureProfileDefaultSources([sibling?.compat])).toEqual([]);
  });

  it("keeps an installed source entry unmarked even with a matching scalar", () => {
    const models = [{ id: "model", compat: { defaultThinkingLevel: "high" } }];
    const modelCatalog = { providers: { fixture: { models } } };
    const prepared = prepare({ origin: "global", officialProviders: ["fixture"], modelCatalog });
    expect(prepared.modelCatalog).toBe(modelCatalog);
    expect(prepared.defaults).toBeUndefined();
  });

  const packagedDiscovery = {
    origin: "global",
    officialProviders: ["fixture"],
    providerCatalogEntry: "./dist/provider-discovery.js",
    providerDiscoverySource: "/plugins/fixture/dist/provider-discovery.js",
  };

  function discoveryCatalog(...levels: (string | undefined)[]) {
    const models = levels.map((defaultThinkingLevel) => ({
      id: "model",
      compat: { defaultThinkingLevel },
    }));
    return { providers: { fixture: { models } } };
  }

  it.each(["global", "config"])("binds an official packaged discovery default for %s", (origin) => {
    const modelCatalog = discoveryCatalog("high");
    const prepared = prepare({ ...packagedDiscovery, origin, modelCatalog });
    const compat = prepared.modelCatalog?.providers?.fixture?.models[0]?.compat;
    expect(compat?.defaultThinkingLevel).toBe("high");
    const sources = captureProfileDefaultSources([compat]);
    const [source] = sources;
    expect(source).toStrictEqual({
      profileId: "fixture/model",
      pluginId: "fixture",
      provider: "fixture",
      model: "model",
      providerCatalogEntry: "provider-discovery.ts",
      packagedProviderCatalogEntry: "./dist/provider-discovery.js",
      defaultThinkingLevel: "high",
      scope: "catalog",
    });
    const scoped = prepared.defaults?.fixture?.models[0]?.compat;
    expect(captureProfileDefaultSources([scoped])[0]).toBe(source);
    expect(isCatalogOnlyProfileDefault(scoped)).toBe(true);
    const worker = structuredClone({
      compat,
      bindings: captureProfileDefaultBindings([compat], sources),
    });
    expect(hasProfileDefaultOrigin(worker.compat)).toBe(false);
    restoreProfileDefaultBindings(sources, worker.bindings);
    expect(captureProfileDefaultSources([worker.compat])[0]).toBe(source);
    expect(isCatalogOnlyProfileDefault(worker.compat)).toBe(true);
  });

  it.each([
    { origin: "bundled" },
    { origin: "workspace" },
    { officialProviders: undefined },
    { officialProviders: ["other"] },
    { providerCatalogEntry: undefined, providerDiscoverySource: undefined },
    { providerCatalogEntry: "./dist/other.js" },
    { providerDiscoverySource: undefined },
    { providerDiscoverySource: "   " },
    { modelCatalog: discoveryCatalog(undefined) },
    { modelCatalog: discoveryCatalog("low") },
    { modelCatalog: discoveryCatalog("high", "high") },
    { modelCatalog: discoveryCatalog("low", "high") },
  ])("leaves unowned or ambiguous packaged discovery defaults unmarked for %j", (overrides) => {
    const params = { ...packagedDiscovery, modelCatalog: discoveryCatalog("high"), ...overrides };
    const prepared = prepare(params);
    expect(prepared.modelCatalog).toBe(params.modelCatalog);
    expect(prepared.defaults).toBeUndefined();
  });

  it("selects the prepared profile for an official manifest-only install", () => {
    const models = [
      {
        id: "model",
        reasoning: true,
        compat: { defaultThinkingLevel: "low", thinkingLevels: ["low", "high"] },
      },
    ];
    const prepared = prepare({
      ...manifestOnly,
      origin: "global",
      officialProviders: ["fixture"],
      modelCatalog: { providers: { fixture: { models } } },
    });
    const model = expectDefined(prepared.modelCatalog?.providers?.fixture?.models[0], "model");
    expect(model.compat?.defaultThinkingLevel).toBe("low");
    expect(
      resolveThinkingSelectionForModel({
        provider: "fixture",
        model: "model",
        agentRuntime: "openclaw",
        catalog: [{ ...model, provider: "fixture" }],
        preparedModelProfile: prepareThinkingProfileFixture({
          provider: "fixture",
          modelId: "model",
          wireModelId: "model",
          level: "high",
        }),
      }),
    ).toEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
      requestedProfileDefault: true,
    });
  });

  it.each([
    { values: ["high"], expected: "high" },
    { values: [undefined], expected: "medium" },
    { values: ["low", "low"], expected: "low" },
    { values: ["high", "low"], expected: "high" },
  ])("keeps stale or ambiguous manifest defaults unmarked for $values", ({ values, expected }) => {
    const models = values.map((defaultThinkingLevel) => ({
      id: "model",
      reasoning: true,
      compat: { defaultThinkingLevel, thinkingLevels: ["low", "medium", "high"] },
    }));
    const modelCatalog = { providers: { fixture: { models } } };
    const before = structuredClone(modelCatalog);
    const installed = prepare({
      ...manifestOnly,
      origin: "config",
      officialProviders: ["fixture"],
      modelCatalog,
    });
    expect(installed.modelCatalog).toBe(modelCatalog);
    expect(installed.defaults).toBeUndefined();
    const prepared = prepare({ ...manifestOnly, modelCatalog });
    expect(prepared.modelCatalog).toBe(modelCatalog);
    expect(modelCatalog).toStrictEqual(before);
    expect(prepared.defaults).toBeUndefined();
    expect(captureProfileDefaultSources(models.map((model) => model.compat))).toEqual([]);
    const selection = resolveThinkingSelectionForModel({
      provider: "fixture",
      model: "model",
      agentRuntime: "openclaw",
      catalog: [{ ...models[0]!, provider: "fixture" }],
      preparedModelProfile: prepareThinkingProfileFixture({
        provider: "fixture",
        modelId: "model",
        wireModelId: "model",
        level: "low",
      }),
    });
    expect(selection).toEqual({ requestedLevel: expected, level: expected, supported: true });
  });

  it.each([
    { origin: "global" },
    { origin: "config" },
    { origin: "workspace" },
    { origin: "workspace", officialProviders: ["fixture"] },
    { origin: "global", officialProviders: ["other"] },
    { pluginId: "other" },
    { pluginId: "fixture" },
    { providerCatalogEntry: "" },
    { providerCatalogEntry: "catalog.ts" },
    { providerDiscoverySource: "" },
    { providerDiscoverySource: "/plugins/static-owner/catalog.ts" },
    {
      providerCatalogEntry: "./dist/catalog.js",
      providerDiscoverySource: "/plugins/static-owner/dist/catalog.js",
    },
  ])("leaves a packaged default unmarked for an unadmitted route %j", (overrides) => {
    const modelCatalog = {
      providers: {
        fixture: { models: [{ id: "model", compat: { defaultThinkingLevel: "low" } }] },
      },
    };
    const prepared = prepare({ ...manifestOnly, ...overrides, modelCatalog });
    expect(prepared.defaults).toBeUndefined();
    expect(prepared.modelCatalog).toBe(modelCatalog);
    const unmarked = prepared.modelCatalog?.providers?.fixture?.models[0];
    expect(unmarked?.compat?.defaultThinkingLevel).toBe("low");
    expect(captureProfileDefaultSources([unmarked?.compat])).toEqual([]);
  });

  it.each([
    ["other", "model"],
    ["fixture", "model-preview"],
  ])("does not project a manifest-only default onto %s/%s", (provider, id) => {
    const modelCatalog = { providers: { [provider]: { models: [{ id }] } } };
    const prepared = prepare({ ...manifestOnly, modelCatalog });
    expect(prepared.defaults).toBeUndefined();
    expect(prepared.modelCatalog).toBe(modelCatalog);
    expect(prepared.modelCatalog?.providers?.[provider]?.models[0]?.compat).toBeUndefined();
  });

  it("copies and freezes only scalar defaults without mutating the manifest", () => {
    const modelCatalog: ModelCatalog = {
      providers: {
        fixture: {
          baseUrl: "https://models.example/v1",
          headers: { Authorization: "manifest-header" },
          models: [{ id: "model", headers: { "X-Model": "header" } }],
        },
      },
    };
    const { defaults } = prepare({ modelCatalog });
    const selected = defaults!.fixture!;
    expect(structuredClone(selected)).toEqual({
      models: [{ id: "model", compat: { defaultThinkingLevel: "high" } }],
    });
    for (const value of [
      defaults,
      selected,
      selected.models,
      selected.models[0],
      selected.models[0]!.compat,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(modelCatalog.providers?.fixture?.models[0]?.compat).toBeUndefined();
  });

  it("preserves the source through the real manifest planner normalization", () => {
    const entry = row();
    expect(entry.compat?.defaultThinkingLevel).toBe("high");
    expect(originKeys(entry.compat)).toHaveLength(1);
    expect(
      originKeys(copyProfileDefaultOrigin({ defaultThinkingLevel: "high" }, undefined)),
    ).toHaveLength(0);
  });

  it("replaces the raw baseline but preserves later config and hosted defaults", () => {
    const modelCatalog: ModelCatalog = {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "https://models.example/v1",
          models: [{ id: "model", compat: { defaultThinkingLevel: "low", supportsTools: true } }],
        },
      },
    };
    const prepared = prepare({ modelCatalog });
    const base = planManifestModelCatalogRows({
      registry: { plugins: [{ id: "fixture", modelCatalog: prepared.modelCatalog }] },
    }).rows[0]!;
    expect(base.compat).toMatchObject({ defaultThinkingLevel: "high", supportsTools: true });
    expect(captureProfileDefaultSources([base.compat])[0]).toBe(
      captureProfileDefaultSources([prepared.defaults!.fixture!.models[0]!.compat])[0],
    );
    const configured = resolveCatalogOwnedModelCompat({
      catalogRoute: base,
      catalogCompat: base.compat,
      configuredRoute: base,
      configuredCompat: { defaultThinkingLevel: "low" },
    });
    expect(configured?.defaultThinkingLevel).toBe("low");
    expect(originKeys(configured)).toEqual([]);
    const hosted = planManifestModelCatalogRows({
      registry: { plugins: [{ id: "fixture", modelCatalog: prepared.modelCatalog }] },
      resolveRemoteProvider: () => ({
        models: [{ id: "model", compat: { defaultThinkingLevel: "low" } }],
      }),
    }).rows[0]!;
    expect(hosted.compat?.defaultThinkingLevel).toBe("low");
    expect(originKeys(hosted.compat)).toEqual([]);
    expect(modelCatalog.providers?.fixture?.models[0]?.compat?.defaultThinkingLevel).toBe("low");
  });

  it.each([
    { defaultThinkingLevel: "high" },
    { thinkingLevels: ["off", "high"] },
    { supportedReasoningEfforts: ["high"] },
    { supportsReasoningEffort: true },
    { reasoningEffortMap: { high: "high" } },
  ])("clears source ownership when config states its own profile: %j", (configuredCompat) => {
    const base = row();
    const compat = resolveCatalogOwnedModelCompat({
      catalogRoute: base,
      catalogCompat: base.compat,
      configuredRoute: base,
      configuredCompat,
    });
    expect(originKeys(compat)).toHaveLength(0);
  });

  it("preserves unrelated overlay facts but clears a route change", () => {
    const base = row();
    expect(
      originKeys(overlayCatalogMetadata(base, { ...base, compat: { supportsTools: true } }).compat),
    ).toHaveLength(1);
    expect(
      originKeys(
        overlayCatalogMetadata(base, {
          ...base,
          baseUrl: "https://other.example/v1",
          compat: undefined,
        }).compat,
      ),
    ).toHaveLength(0);
  });

  it("an explicit hosted default owns the value even when it equals the generated default", () => {
    const prepared = prepare();
    const plan = planManifestModelCatalogRows({
      registry: { plugins: [{ id: "fixture", modelCatalog: prepared.modelCatalog }] },
      resolveRemoteProvider: () => ({
        models: [{ id: "model", compat: { defaultThinkingLevel: "high" } }],
      }),
    });
    expect(plan.rows[0]?.compat?.defaultThinkingLevel).toBe("high");
    expect(originKeys(plan.rows[0]?.compat)).toHaveLength(0);
  });

  it("passes the same captured defaults to live and sterile catalog hooks", async () => {
    const prepared = prepare();
    const contexts: unknown[] = [];
    const run = vi.fn(async (ctx: ProviderCatalogContext) => {
      contexts.push(ctx.manifestModelDefaults);
      return null;
    });
    const provider = bindProviderManifestModelDefaults(
      {
        id: "fixture",
        label: "Fixture",
        docsPath: "/providers/models",
        auth: [],
        catalog: { run },
        staticCatalog: { run },
      },
      prepared.defaults,
    );
    await runProviderCatalog({
      provider,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    await runProviderStaticCatalog({ provider });
    expect(contexts).toEqual([prepared.defaults!.fixture, prepared.defaults!.fixture]);
    expect(contexts[0]).toBe(contexts[1]);
    expect(readProviderManifestModelDefaults({ id: "fixture" })).toBeUndefined();
  });

  it("roundtrips the winning source across input and output clones without model matching", () => {
    const input = row();
    const sources = captureProfileDefaultSources([input.compat]);
    expect(sources[0]).not.toHaveProperty("scope");
    expect(isCatalogOnlyProfileDefault(input.compat)).toBe(false);
    const received = structuredClone({
      sources,
      row: input,
      bindings: captureProfileDefaultBindings([input.compat], sources),
    });
    expect(originKeys(received.row.compat)).toHaveLength(0);
    expect(received.bindings[0]?.target).toBe(received.row.compat);
    restoreProfileDefaultBindings(received.sources, received.bindings);
    const output = overlayCatalogMetadata(received.row, {
      ...received.row,
      compat: { supportsTools: true },
    });
    const returned = structuredClone({
      row: output,
      bindings: captureProfileDefaultBindings([output.compat], received.sources),
    });
    restoreProfileDefaultBindings(sources, returned.bindings);
    expect(captureProfileDefaultSources([returned.row.compat])[0]).toBe(sources[0]);
    expect(isCatalogOnlyProfileDefault(returned.row.compat)).toBe(false);
    expect(returned.row.compat?.supportsTools).toBe(true);
    expect(returned.row.compat?.defaultThinkingLevel).toBe("high");
  });

  it.each(["bundled", "global", "config"] as const)(
    "retains the manifest-only %s default scope through catalog and worker projections",
    (origin) => {
      const catalogOnly = origin !== "bundled";
      const prepared = prepare({
        ...manifestOnly,
        origin,
        officialProviders: ["fixture"],
        modelCatalog: {
          providers: {
            fixture: { models: [{ id: "model", compat: { defaultThinkingLevel: "low" } }] },
          },
        },
      });
      const input = planManifestModelCatalogRows({
        registry: { plugins: [{ id: "static-owner", modelCatalog: prepared.modelCatalog }] },
      }).rows[0]!;
      const sources = captureProfileDefaultSources([input.compat]);
      expect(sources).toStrictEqual([
        {
          profileId: "fixture/static",
          pluginId: "static-owner",
          provider: "fixture",
          model: "model",
          defaultThinkingLevel: "low",
          ...(catalogOnly ? { scope: "catalog" } : {}),
        },
      ]);
      expect(hasProfileDefaultOrigin(input.compat)).toBe(true);
      expect(isCatalogOnlyProfileDefault(input.compat)).toBe(catalogOnly);
      expect(isCatalogOnlyProfileDefault({ defaultThinkingLevel: "low" })).toBe(false);
      const received = structuredClone({
        sources,
        row: input,
        bindings: captureProfileDefaultBindings([input.compat], sources),
      });
      expect(hasProfileDefaultOrigin(received.row.compat)).toBe(false);
      restoreProfileDefaultBindings(received.sources, received.bindings);
      const output = overlayCatalogMetadata(received.row, {
        ...received.row,
        compat: { supportsTools: true },
      });
      const returned = structuredClone({
        row: output,
        bindings: captureProfileDefaultBindings([output.compat], received.sources),
      });
      restoreProfileDefaultBindings(sources, returned.bindings);
      expect(captureProfileDefaultSources([returned.row.compat])[0]).toBe(sources[0]);
      expect(isCatalogOnlyProfileDefault(returned.row.compat)).toBe(catalogOnly);
      expect(returned.row.compat).toMatchObject({
        defaultThinkingLevel: "low",
        supportsTools: true,
      });
    },
  );

  it("captures metadata and configured targets at the actual worker intake", async () => {
    const prepared = prepare();
    const compat = prepared.defaults!.fixture!.models[0]!.compat;
    const input = createPreparedModelCatalogWorkerInput({
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "fixture",
            modelCatalog: prepared.modelCatalog,
            manifestModelDefaults: prepared.defaults,
          },
        ],
      }),
      agentFacts: catalogAgentFacts(
        { config: {}, agentDir: "/tmp/profile-catalog" },
        {},
        {
          configuredRuntimeModels: [
            {
              provider: "fixture",
              modelId: "model",
              model: makeProviderModelFixture({
                provider: "fixture",
                id: "model",
                api: "openai-completions",
                baseUrl: "https://models.example/v1",
                compat: { ...compat, supportsStore: false },
              }),
            },
          ],
        },
      ),
    });
    expect(input.profileDefaultSources).toHaveLength(1);
    const received = structuredClone(input);
    restoreProfileDefaultBindings(
      received.profileDefaultSources!,
      received.metadataProfileDefaultBindings!,
    );
    const metadata = restorePluginMetadataSnapshot(received.pluginMetadataSnapshot);
    restoreProfileDefaultBindings(
      received.profileDefaultSources!,
      received.metadataProfileDefaultBindings!,
    );
    restoreProfileDefaultBindings(
      received.profileDefaultSources!,
      received.configuredProfileDefaultBindings!,
    );
    expect(
      captureProfileDefaultSources([
        metadata.plugins[0]!.modelCatalog!.providers!.fixture!.models[0]!.compat,
        received.catalogFacts.configuredRuntimeModels[0]!.model.compat,
      ]),
    ).toEqual(received.profileDefaultSources);
    const defaults = metadata.plugins[0]!.manifestModelDefaults!;
    expect(Object.isFrozen(defaults)).toBe(true);
    const run = vi.fn(async (ctx: ProviderCatalogContext) => {
      const restored = ctx.manifestModelDefaults!;
      expect(Object.isFrozen(restored)).toBe(true);
      expect(Object.isFrozen(restored.models)).toBe(true);
      expect(Object.isFrozen(restored.models[0])).toBe(true);
      expect(Object.isFrozen(restored.models[0]!.compat)).toBe(true);
      expect(Reflect.set(restored, "models", [])).toBe(false);
      expect(Reflect.set(restored.models, "0", {})).toBe(false);
      expect(Reflect.set(restored.models[0]!, "id", "changed")).toBe(false);
      expect(Reflect.set(restored.models[0]!.compat, "defaultThinkingLevel", "low")).toBe(false);
      return null;
    });
    const provider = bindProviderManifestModelDefaults(
      {
        id: "fixture",
        label: "Fixture",
        docsPath: "/providers/models",
        auth: [],
        staticCatalog: { run },
      },
      defaults,
    );
    await runProviderStaticCatalog({ provider });
    expect(run).toHaveBeenCalledOnce();
    expect(readProviderManifestModelDefaults(provider)).toBe(defaults.fixture);
    expect(defaults.fixture!.models[0]!.compat.defaultThinkingLevel).toBe("high");
  });

  it("restores fresh configured targets using a retained table without retaining old targets", () => {
    const input = row();
    const sources = captureProfileDefaultSources([input.compat]);
    const retainedSources = structuredClone(sources);
    for (let index = 0; index < 2; index++) {
      const configured = { ...input, compat: { ...input.compat } };
      const received = structuredClone({
        configured,
        bindings: captureProfileDefaultBindings([configured.compat], sources),
      });
      restoreProfileDefaultBindings(retainedSources, received.bindings);
      expect(captureProfileDefaultSources([received.configured.compat])[0]).toBe(
        retainedSources[0],
      );
    }
    const override = overlayCatalogMetadata(input, {
      ...input,
      compat: { defaultThinkingLevel: "high" },
    });
    expect(captureProfileDefaultBindings([override.compat], sources)).toEqual([]);
    expect(captureProfileDefaultBindings([{ defaultThinkingLevel: "high" }], sources)).toEqual([]);
  });

  it("refuses a source outside the retained table instead of trusting an equal scalar", () => {
    const first = row();
    const second = row();
    const sources = captureProfileDefaultSources([first.compat]);
    expect(() => captureProfileDefaultBindings([second.compat], sources)).toThrow(
      "outside the captured catalog generation",
    );
    expect(() =>
      restoreProfileDefaultBindings(sources, [
        { target: { defaultThinkingLevel: "high" }, sourceIndex: 1 },
      ]),
    ).toThrow("Unknown profile default source");
  });
});
