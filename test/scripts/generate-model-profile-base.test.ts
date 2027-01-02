import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ModelCatalogModel } from "@openclaw/model-catalog-core/model-catalog-types";
import { assert, expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { PLUGIN_MODEL_PROFILE_BINDINGS } from "../../src/agents/model-profiles/plugin-bindings.generated.js";
import { planManifestModelCatalogRows } from "../../src/model-catalog/manifest-planner.js";
import type { PluginManifest } from "../../src/plugins/manifest-types.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../../src/plugins/provider-manifest-defaults.generated.js";
import {
  captureProfileDefaultSources,
  prepareProviderManifestModelDefaults,
} from "../../src/plugins/provider-manifest-defaults.js";
import type { ProfileDefaultSource } from "../../src/plugins/provider-manifest-defaults.types.js";

const root = path.resolve(import.meta.dirname, "../..");

it("reproduces every checked-in profile and defaults module byte for byte", async () => {
  const outputs = await generateModelProfileModules();
  const files = globSync(
    [
      "src/agents/model-profiles/*.generated.ts",
      "src/plugins/provider-manifest-defaults.generated.ts",
      "extensions/*/model-profiles/*.generated.ts",
    ],
    { cwd: root },
  );
  expect(
    [...outputs.keys()].filter((file) => !file.endsWith("/openclaw.plugin.json")).toSorted(),
  ).toEqual(files.map((file) => file.split(path.sep).join("/")).toSorted());
  expect(outputs.has("extensions/deepseek/openclaw.plugin.json")).toBe(true);
  for (const [file, content] of outputs) {
    expect(content, file).toBe(readFileSync(path.join(root, file), "utf8"));
  }
  const inheritedSolBindings = PLUGIN_MODEL_PROFILE_BINDINGS.filter(([profile]) =>
    /^openai-gpt-(?:6|5-6)-sol$/u.test(profile.metadata.name),
  );
  expect(
    inheritedSolBindings.map(([profile, selector]) => ({
      id: profile.metadata.namespace + "/" + profile.metadata.name,
      parent: profile.extends,
      selector,
      scope: profile.appliesTo,
    })),
  ).toEqual([
    {
      id: "openclaw/openai-gpt-6-sol",
      parent: "openclaw/openai",
      selector: { classId: "openclaw:openai-gpt-6-sol" },
      scope: { providers: ["openai"], classes: ["openclaw:openai-gpt-6-sol"], tasks: ["chat"] },
    },
    {
      id: "openclaw/openai-gpt-5-6-sol",
      parent: "openclaw/openai-gpt-5",
      selector: { classId: "openclaw:openai-gpt-5-6-sol" },
      scope: { providers: ["openai"], classes: ["openclaw:openai-gpt-5-6-sol"], tasks: ["chat"] },
    },
  ]);
  const manifests = [...outputs.keys()]
    .filter((file) => file.endsWith("/openclaw.plugin.json"))
    .map((file) => {
      const loaded = loadPluginManifest(path.dirname(path.join(root, file)));
      assert(loaded.ok, file);
      return loaded.manifest;
    });
  const defaults: readonly ProfileDefaultSource[] = PROVIDER_MANIFEST_MODEL_DEFAULTS;
  for (const source of defaults) {
    const owners = manifests.filter((manifest) => manifest.id === source.pluginId);
    expect(owners, source.pluginId).toHaveLength(1);
    const [owner] = owners;
    expect(owner?.providerCatalogEntry).toBe(source.providerCatalogEntry);
    const matches = owner?.modelCatalog?.providers?.[source.provider]?.models.filter(
      (row) => row.id === source.model,
    );
    expect(matches, source.profileId).toMatchObject([
      { compat: { defaultThinkingLevel: source.defaultThinkingLevel } },
    ]);
  }
  expectStableCatalog(manifests, defaults);
});

function expectStableCatalog(
  manifests: PluginManifest[],
  defaults: readonly ProfileDefaultSource[],
) {
  const aliases = new Map(
    manifests.flatMap(({ modelCatalog }) =>
      Object.entries(modelCatalog?.aliases ?? {}).map(
        ([id, alias]) => [id, alias.provider] as const,
      ),
    ),
  );
  const prepare = (plugins: PluginManifest[]) =>
    plugins.map((plugin) => ({
      ...plugin,
      modelCatalog: prepareProviderManifestModelDefaults({
        pluginId: plugin.id,
        origin: "bundled",
        providerCatalogEntry: plugin.providerCatalogEntry,
        providerDiscoverySource: plugin.providerCatalogEntry,
        modelCatalog: plugin.modelCatalog,
      }).modelCatalog,
    }));
  const first = prepare(manifests);
  const second = prepare(first);
  for (const providerFilters of [undefined, [...aliases.keys()]]) {
    const plan = (plugins: PluginManifest[], hosted = false) =>
      planManifestModelCatalogRows({
        registry: { plugins },
        providerFilters,
        resolveRemoteProvider: hosted
          ? (provider) => ({
              models: defaults
                .filter((source) => source.provider === provider)
                .map(({ model, defaultThinkingLevel }) => ({
                  id: model,
                  compat: { defaultThinkingLevel },
                })),
            })
          : undefined,
      });
    const baseline = plan(manifests);
    expect(baseline.conflicts).toEqual([]);
    if (providerFilters) {
      expect(new Set(baseline.rows.map((row) => row.provider))).toEqual(new Set(providerFilters));
    }
    for (const plugins of [first, second]) {
      const prepared = plan(plugins);
      // Compare the published plan before the picker drops duplicate keys. The private
      // origin symbols are deliberately excluded by structured clone and checked separately.
      expect(structuredClone(prepared)).toStrictEqual(baseline);
      for (const row of prepared.rows) {
        const provider = aliases.get(row.provider) ?? row.provider;
        const expected = defaults.filter(
          (source) => source.provider === provider && source.model === row.id,
        );
        expect(captureProfileDefaultSources([row.compat]), row.mergeKey).toEqual(expected);
      }
    }
    const hosted = plan(second, true);
    expect(structuredClone(hosted)).toStrictEqual(plan(manifests, true));
    expect(captureProfileDefaultSources(hosted.rows.map((row) => row.compat))).toEqual([]);
  }
}

it("binds each catalog default to its exact host profile and model", () => {
  for (const { profileId, model, provider } of PROVIDER_MANIFEST_MODEL_DEFAULTS) {
    const matches = PLUGIN_MODEL_PROFILE_BINDINGS.filter(
      ([profile, selector]) =>
        "canonicalModelId" in selector &&
        selector.canonicalModelId === model &&
        profile.appliesTo?.providers?.includes(provider),
    );
    expect(matches.map(([{ metadata }]) => `${metadata.namespace}/${metadata.name}`)).toEqual([
      profileId,
    ]);
  }
});

it("shares one profile across exact Muse selectors and excludes audio tables", () => {
  const bindings = PLUGIN_MODEL_PROFILE_BINDINGS.filter(
    ([profile]) => profile.metadata.name === "meta-muse-spark-standard",
  );
  expect(new Set(bindings.map(([profile]) => profile)).size).toBe(1);
  expect(bindings.map(([, selector]) => selector)).toEqual([
    { canonicalModelId: "muse-spark-1.3-contributor" },
    { canonicalModelId: "muse-spark-1.2" },
    { canonicalModelId: "muse-spark-1.2-contributor" },
    { canonicalModelId: "muse-spark-1.1" },
  ]);
  for (const [profile] of PLUGIN_MODEL_PROFILE_BINDINGS) {
    expect(profile.appliesTo?.tasks).toEqual(["chat"]);
  }
});

function generateInterleavedDefaults(opusModel = "claude-opus-5-5") {
  return generateModelProfileModules([
    [
      "ANTHROPIC_SONNET_55",
      "extensions/anthropic/model-profiles/sonnet-5-5.yml",
      { provider: "anthropic", model: "claude-sonnet-5-5" },
    ],
    [
      "DEEPSEEK_V4_FLASH",
      "extensions/deepseek/model-profiles/v4-flash.yml",
      { provider: "deepseek", model: "deepseek-v4-flash" },
    ],
    [
      "ANTHROPIC_OPUS_55",
      "extensions/anthropic/model-profiles/opus-5-5.yml",
      { provider: "anthropic", model: opusModel },
    ],
  ]);
}

it("keeps binding order and updates only the selected models in each packaged manifest", async () => {
  const outputs = await generateInterleavedDefaults();
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    `export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "openclaw/anthropic-sonnet-5-5",
    pluginId: "anthropic",
    providerCatalogEntry: "./provider-discovery.ts",
    packagedProviderCatalogEntry: "./dist/provider-discovery.js",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "openclaw/deepseek-v4-flash",
    pluginId: "deepseek",
    providerCatalogEntry: "./provider-discovery.ts",
    packagedProviderCatalogEntry: "./dist/provider-discovery.js",
    provider: "deepseek",
    model: "deepseek-v4-flash",
    defaultThinkingLevel: "high",
  },
  {
    profileId: "openclaw/anthropic-opus-5-5",
    pluginId: "anthropic",
    providerCatalogEntry: "./provider-discovery.ts",
    packagedProviderCatalogEntry: "./dist/provider-discovery.js",
    provider: "anthropic",
    model: "claude-opus-5-5",
    defaultThinkingLevel: "medium",
  },
] as const;`,
  );
  const file = "extensions/anthropic/openclaw.plugin.json";
  const expected = JSON.parse(readFileSync(path.join(root, file), "utf8"));
  const rows: ModelCatalogModel[] = expected.modelCatalog.providers.anthropic.models;
  for (const [id, level] of [
    ["claude-sonnet-5-5", "high"],
    ["claude-opus-5-5", "medium"],
  ] as const) {
    const row = rows.find((model) => model.id === id)!;
    row.compat = { ...row.compat, defaultThinkingLevel: level };
  }
  expect(JSON.parse(outputs.get(file)!)).toStrictEqual(expected);
  const deepseek = "extensions/deepseek/openclaw.plugin.json";
  expect(outputs.get(deepseek)).toBe(readFileSync(path.join(root, deepseek), "utf8"));
});

it("rejects distinct profiles targeting the same plugin output and model", async () => {
  await expect(generateInterleavedDefaults("claude-sonnet-5-5")).rejects.toThrow(
    "Duplicate manifest default for claude-sonnet-5-5 in extensions/anthropic/openclaw.plugin.json",
  );
});

it("rejects a default for a model absent from the owning manifest", async () => {
  const source = "extensions/deepseek/model-profiles/v4-flash.yml";
  await expect(
    generateModelProfileModules([
      ["DEEPSEEK_V4_FLASH", source, { provider: "deepseek", model: "unknown" }],
    ]),
  ).rejects.toThrow("Invalid profile-to-manifest default association: " + source);
});
