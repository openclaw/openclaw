import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ModelCatalogModel } from "@openclaw/model-catalog-core/model-catalog-types";
import { assert, expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../../src/plugins/provider-manifest-defaults.generated.js";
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
