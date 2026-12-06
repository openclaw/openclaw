import fs from "node:fs";
import path from "node:path";
import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { expect, it } from "vitest";
import { buildDeepSeekProvider, DEEPSEEK_MODEL_CATALOG } from "../../extensions/deepseek/api.js";
import deepseekPlugin from "../../extensions/deepseek/index.js";
import manifest from "../../extensions/deepseek/openclaw.plugin.json" with { type: "json" };
import {
  assembleModelCatalogBundle,
  assembleVersionedModelCatalogBundle,
} from "../../scripts/publish-model-catalog.mts";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../../src/plugins/provider-manifest-defaults.generated.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
  prepareProviderManifestModelDefaults,
} from "../../src/plugins/provider-manifest-defaults.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const modelId = "deepseek-v4-flash";
const ids = [modelId, "deepseek-v4-pro", "deepseek-v4-flash-vision-exp", "deepseek-flash"];

it("publishes the actual YAML default while keeping standalone models unmarked", async () => {
  const yaml = parseAgentProfileV2Yaml(
    fs.readFileSync(path.join(repoRoot, "extensions/deepseek/model-profiles/v4-flash.yml"), "utf8"),
  );
  expect(yaml.spec.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("high");
  expect(PROVIDER_MANIFEST_MODEL_DEFAULTS).toContainEqual({
    profileId: "openclaw/deepseek-v4-flash",
    pluginId: "deepseek",
    providerCatalogEntry: "./provider-discovery.ts",
    provider: "deepseek",
    model: modelId,
    defaultThinkingLevel: "high",
  });
  expect(manifest.modelCatalog.providers.deepseek.models[0]?.compat).not.toHaveProperty(
    "defaultThinkingLevel",
  );
  const before = structuredClone(manifest);
  const seeds = Array.from({ length: 100 }, (_, index) => ({ id: `seed-${index}` }));
  const published = await assembleModelCatalogBundle({
    manifests: [
      {
        pluginId: "deepseek",
        manifestPath: path.join(repoRoot, "extensions/deepseek/openclaw.plugin.json"),
        manifest,
      },
      {
        pluginId: "seeds",
        manifestPath: "seeds/openclaw.plugin.json",
        manifest: {
          modelCatalog: { providers: { anthropic: { models: seeds }, openai: { models: seeds } } },
        },
      },
    ],
    generatedAt: 42,
    sourceCommit: "fixture",
  });
  const v2 = await assembleVersionedModelCatalogBundle(
    published,
    new WeakMap(),
    undefined,
    [],
    {},
    2,
  );
  const v3 = await assembleVersionedModelCatalogBundle(
    published,
    new WeakMap(),
    undefined,
    [],
    {},
    3,
  );
  const plain = buildDeepSeekProvider();
  expect(plain.models).toBe(DEEPSEEK_MODEL_CATALOG);
  expect(plain.models.map((row) => row.id)).toEqual(ids);
  expect(plain.models.map((row) => row.compat?.defaultThinkingLevel)).toEqual([
    "high",
    "high",
    "high",
    "high",
  ]);
  for (const row of plain.models) {
    expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    const raw = manifest.modelCatalog.providers.deepseek.models.find(
      (entry) => entry.id === row.id,
    )!;
    expect(row).toMatchObject({ ...raw, compat: { ...raw.compat, defaultThinkingLevel: "high" } });
  }
  for (const rows of [
    published.providers.deepseek!.models,
    v2.models.filter((row) => row.provider === "deepseek"),
    v3.models.filter((row) => row.provider === "deepseek"),
  ]) {
    expect(rows.map((row) => row.id).toSorted()).toEqual(ids.toSorted());
    expect(rows.map((row) => row.compat?.defaultThinkingLevel)).toEqual([
      "high",
      "high",
      "high",
      "high",
    ]);
    for (const row of rows) {
      expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
      expect(Object.getOwnPropertySymbols(row.compat!)).toEqual([]);
    }
  }
  expect(manifest).toEqual(before);
});

it("carries the admitted source through the registered catalog to generic thinking", async () => {
  const prepared = prepareProviderManifestModelDefaults({
    pluginId: manifest.id,
    origin: "bundled",
    providerCatalogEntry: manifest.providerCatalogEntry,
    providerDiscoverySource: path.join(repoRoot, "extensions/deepseek/provider-discovery.ts"),
    modelCatalog: normalizeModelCatalog(manifest.modelCatalog, {
      ownedProviders: new Set(manifest.providers),
    }),
  });
  const defaults = prepared.defaults!.deepseek!;
  const original = structuredClone(DEEPSEEK_MODEL_CATALOG);
  const provider = bindProviderManifestModelDefaults(
    await registerSingleProviderPlugin(deepseekPlugin),
    prepared.defaults,
  );
  const result = await runProviderStaticCatalog({ provider });
  expect(result && "provider" in result).toBe(true);
  if (!result || !("provider" in result)) {
    throw new Error("DeepSeek static catalog missing");
  }
  const row = result.provider.models.find((entry) => entry.id === modelId)!;
  expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
  expect(captureProfileDefaultSources([row.compat])[0]).toBe(
    captureProfileDefaultSources([defaults.models[0]!.compat])[0],
  );
  expect(
    result.provider.models
      .filter((entry) => entry.id !== modelId)
      .every((entry) => !hasProfileDefaultOrigin(entry.compat)),
  ).toBe(true);
  const selection = resolveThinkingSelectionForModel({
    provider: "deepseek",
    model: modelId,
    catalog: [{ ...row, provider: "deepseek" }],
    agentRuntime: "openclaw",
    preparedModelProfile: prepareCandidateModelProfile({
      provider: "deepseek",
      modelId,
      wireModelId: row.id,
      runtime: "openclaw",
    }),
  });
  expect(selection).toMatchObject({
    requestedLevel: "high",
    level: "high",
    requestedProfileDefault: true,
  });
  const alternate = prepareThinkingProfileFixture({
    provider: "deepseek",
    modelId,
    wireModelId: row.id,
    level: "low",
  });
  expect(alternate.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(
    "low",
  );
  expect(
    resolveThinkingSelectionForModel({
      provider: "deepseek",
      model: modelId,
      catalog: [{ ...row, provider: "deepseek" }],
      agentRuntime: "openclaw",
      preparedModelProfile: alternate,
    }),
  ).toMatchObject({ requestedLevel: "low", level: "low", requestedProfileDefault: true });
  expect(row.compat?.defaultThinkingLevel).toBe("high");
  expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
  expect(DEEPSEEK_MODEL_CATALOG).toEqual(original);
});
