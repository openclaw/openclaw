import { normalizeModelCatalogProviderRows } from "@openclaw/model-catalog-core/model-catalog-normalize";
import type { ModelCatalogProvider } from "@openclaw/model-catalog-core/model-catalog-types";
import { assert, describe, expect, it } from "vitest";
import { resolveCatalogOwnedModelCompat } from "../agents/model-thinking-compat.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import {
  buildEffectiveManifestProviderConfig,
  buildManifestModelProviderConfig,
  buildManifestProviderCatalogFamily,
  buildSingleProviderApiKeyCatalog,
  findCatalogTemplate,
} from "./provider-catalog.js";
import { runProviderStaticCatalog } from "./provider-discovery.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
  prepareProviderManifestModelDefaults,
  restoreProfileDefaultBindings,
} from "./provider-manifest-defaults.js";

describe("manifest model projection", () => {
  const providerId = "family-host";
  const catalog: ModelCatalogProvider = {
    baseUrl: "http://127.0.0.1:1234/v1",
    api: "openai-completions",
    family: "meta",
    models: [
      {
        id: "compact-chat",
        contextWindow: 32_768,
        maxTokens: 8192,
        parameterCount: 4_000_000_000,
      },
      { id: "declares", family: "zai", contextWindow: 32_768, maxTokens: 8192 },
    ],
  };

  it("rejects a raw manifest row with no runtime input", () => {
    const models = [{ ...catalog.models[0], input: ["document"] }];
    expect(() =>
      buildManifestModelProviderConfig({ providerId, catalog: { ...catalog, models } }),
    ).toThrow("unsupported runtime input document");
  });

  it.each(["bundled", "global"])(
    "projects only exact admitted defaults for a custom %s manifest builder",
    (origin) => {
      const id = "deepseek-v4-flash";
      const seed: ModelCatalogProvider = {
        ...catalog,
        models: [id, `${id}-preview`, id.toUpperCase(), "sibling"].map((modelId) => ({
          id: modelId,
          contextWindow: 32_768,
          maxTokens: 8192,
          compat: { defaultThinkingLevel: "off", supportsTools: true },
        })),
      };
      const before = structuredClone(seed);
      const { defaults } = prepareProviderManifestModelDefaults({
        pluginId: "deepseek",
        origin,
        providerCatalogEntry: "./provider-discovery.ts",
        providerDiscoverySource: "/plugins/deepseek/provider-discovery.ts",
        modelCatalog: { providers: { deepseek: seed } },
      });
      const provider = buildManifestModelProviderConfig({
        providerId: "deepseek",
        catalog: seed,
        manifestModelDefaults: defaults?.deepseek,
      });
      const [exact, ...unadmitted] = provider.models;
      assert(exact);
      expect(exact.compat?.defaultThinkingLevel).toBe(origin === "bundled" ? "high" : "off");
      expect(hasProfileDefaultOrigin(exact.compat)).toBe(origin === "bundled");
      expect(captureProfileDefaultSources([exact.compat])[0]).toBe(
        captureProfileDefaultSources(defaults?.deepseek?.models.map((row) => row.compat) ?? [])[0],
      );
      for (const row of unadmitted) {
        expect(row.compat).toStrictEqual({ defaultThinkingLevel: "off", supportsTools: true });
        expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
      }
      const route = { provider: "deepseek", api: provider.api, baseUrl: provider.baseUrl };
      const configured = resolveCatalogOwnedModelCompat({
        catalogRoute: route,
        catalogCompat: exact.compat,
        configuredRoute: route,
        configuredCompat: { defaultThinkingLevel: "low" },
      });
      expect(configured).toStrictEqual({ defaultThinkingLevel: "low", supportsTools: true });
      expect(hasProfileDefaultOrigin(configured)).toBe(false);
      expect(seed).toStrictEqual(before);
    },
  );

  it("keeps static discovery defaults scoped to the selected family member", async () => {
    const ids = ["tencent-tokenhub", "tencent-tokenplan"];
    const shared = {
      ...catalog,
      models: ["hy4", "hy4-flash"].map((id) => ({
        id,
        contextWindow: 32_768,
        maxTokens: 8192,
        compat: { defaultThinkingLevel: "high" },
      })),
    };
    const family = buildManifestProviderCatalogFamily({
      surfaces: ids.map((id) => ({ id, label: id, catalog: shared })),
    });
    const before = await family.staticCatalog();
    expect(family.staticDiscovery.map((provider) => provider.id)).toEqual(ids);
    for (const [index, provider] of family.staticDiscovery.entries()) {
      const model = shared.models[index]!.id;
      const source = {
        profileId: `fixture/${provider.id}-${model}`,
        pluginId: "tencent",
        provider: provider.id,
        model,
        defaultThinkingLevel: "high",
      };
      const compat = { defaultThinkingLevel: "high" };
      restoreProfileDefaultBindings([source], [{ target: compat, sourceIndex: 0 }]);
      const defaults = { [provider.id]: { models: [{ id: model, compat }] } };
      for (const member of family.staticDiscovery) {
        const result = await runProviderStaticCatalog({
          provider: bindProviderManifestModelDefaults(member, defaults),
        });
        assert(result && "provider" in result);
        expect(result.provider.models).toHaveLength(shared.models.length);
        for (const row of result.provider.models) {
          const selected = member.id === provider.id && row.id === model;
          expect(row.compat?.defaultThinkingLevel).toBe("high");
          expect(captureProfileDefaultSources([row.compat])[0]).toBe(selected ? source : undefined);
        }
      }
    }
    expect(await family.staticCatalog()).toStrictEqual(before);
  });

  it.each([
    ["raw manifest", () => buildManifestModelProviderConfig({ providerId, catalog }).models],
    [
      "effective manifest",
      () =>
        buildEffectiveManifestProviderConfig(
          normalizeModelCatalogProviderRows({
            provider: providerId,
            providerCatalog: catalog,
            source: "manifest",
          }),
        )?.models,
    ],
    [
      "family augmentation",
      () =>
        buildManifestProviderCatalogFamily({
          surfaces: [{ id: providerId, label: "Family host", catalog }],
        }).augmentModelCatalog(),
    ],
  ])("keeps parameters and declared or inherited families through %s", (_name, project) => {
    expect(project()).toEqual([
      expect.objectContaining({
        id: "compact-chat",
        parameterCount: 4_000_000_000,
        family: "meta",
      }),
      expect.objectContaining({ id: "declares", family: "zai" }),
    ]);
  });
});

function createProviderConfig(overrides: Partial<ModelProviderConfig> = {}): ModelProviderConfig {
  return {
    api: "openai-completions",
    baseUrl: "https://default.example/v1",
    models: [],
    ...overrides,
  };
}

describe("findCatalogTemplate", () => {
  it("keeps template priority and the first matching catalog entry", () => {
    const fallback = { provider: "demo", id: "fallback" };
    const preferred = { provider: " DEMO ", id: " Preferred " };
    const duplicate = { provider: "demo", id: "preferred" };
    const entries = [fallback, { provider: "other", id: "preferred" }, preferred, duplicate];

    expect(
      findCatalogTemplate({
        entries,
        providerId: "demo",
        templateIds: ["missing", "PREFERRED", "fallback"],
      }),
    ).toBe(preferred);
  });

  it.each([
    { name: "empty", templateIds: [], matches: false },
    { name: "missing", templateIds: ["missing"], matches: false },
    { name: "explicitly blank", templateIds: [""], matches: true },
  ])("preserves $name template selection", ({ templateIds, matches }) => {
    const entry = { provider: "demo", id: "" };
    expect(findCatalogTemplate({ entries: [entry], providerId: "demo", templateIds })).toBe(
      matches ? entry : undefined,
    );
  });
});

describe("buildSingleProviderApiKeyCatalog", () => {
  it("does not alias provider IDs when selecting templates", () => {
    expect(
      findCatalogTemplate({
        entries: [{ provider: "z.ai", id: "glm-4.7" }],
        providerId: "z-ai",
        templateIds: ["GLM-4.7"],
      }),
    ).toBeUndefined();
  });
  it.each([
    ["missing key", "test-provider", undefined, undefined, undefined],
    ["key injection", "test-provider", "secret-key", undefined, "https://default.example/v1"],
    [
      "explicit URL",
      "test-provider",
      "secret-key",
      " https://override.example/v1/ ",
      "https://override.example/v1/",
    ],
    [
      "exact provider ID",
      "z.ai",
      "secret-key",
      " https://api.z.ai/custom ",
      "https://api.z.ai/custom",
    ],
  ] as const)("%s", async (_name, providerId, apiKey, explicitUrl, expectedUrl) => {
    const result = await buildSingleProviderApiKeyCatalog({
      ctx: {
        config: explicitUrl
          ? { models: { providers: { [providerId]: { baseUrl: explicitUrl, models: [] } } } }
          : {},
        env: {},
        resolveProviderApiKey: (id) => ({ apiKey: id === providerId ? apiKey : undefined }),
        resolveProviderAuth: () => {
          throw new Error("Catalog must use API-key resolution");
        },
      },
      providerId,
      allowExplicitBaseUrl: explicitUrl ? true : undefined,
      buildProvider: () =>
        createProviderConfig(
          providerId === "z.ai" ? { baseUrl: "https://default.example/zai" } : {},
        ),
    });
    expect(result).toEqual(
      apiKey ? { provider: createProviderConfig({ baseUrl: expectedUrl, apiKey }) } : null,
    );
  });
});
