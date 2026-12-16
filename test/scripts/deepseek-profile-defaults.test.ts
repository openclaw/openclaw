import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { expect, it } from "vitest";
import {
  assembleModelCatalogBundle,
  assembleVersionedModelCatalogBundle,
} from "../../scripts/publish-model-catalog.mts";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import { buildOpenAICompatibleLiveModels } from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { discoverOpenClawPlugins } from "../../src/plugins/discovery.js";
import { loadPluginManifestRegistryCore } from "../../src/plugins/manifest-registry.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../../src/plugins/provider-manifest-defaults.generated.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../src/plugins/provider-manifest-defaults.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const pluginRoot = path.join(repoRoot, "extensions/deepseek");
const flashId = "deepseek-v4-flash";
const ids = [flashId, "deepseek-v4-pro", "deepseek-v4-flash-vision-exp", "deepseek-flash"];
const expectedProfiles = new Map([
  [flashId, "openclaw/deepseek-v4-flash"],
  ["deepseek-v4-pro", "openclaw/deepseek-v4-pro"],
  ["deepseek-v4-flash-vision-exp", "openclaw/deepseek-v4-flash-vision-exp"],
  ["deepseek-flash", "openclaw/deepseek-flash"],
]);

it("publishes the actual YAML default as unmarked catalog values", async () => {
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const loaded = loadPluginManifest(pluginRoot);
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    const manifest = loaded.manifest;
    const catalog = expectDefined(manifest.modelCatalog?.providers?.deepseek, "DeepSeek catalog");
    const yaml = parseAgentProfileV2Yaml(
      fs.readFileSync(
        path.join(repoRoot, "extensions/deepseek/model-profiles/v4-flash.yml"),
        "utf8",
      ),
    );
    expect(yaml.spec.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("high");
    expect(PROVIDER_MANIFEST_MODEL_DEFAULTS).toContainEqual({
      profileId: "openclaw/deepseek-v4-flash",
      pluginId: "deepseek",
      providerCatalogEntry: "./provider-discovery.ts",
      packagedProviderCatalogEntry: "./dist/provider-discovery.js",
      provider: "deepseek",
      model: flashId,
      defaultThinkingLevel: "high",
    });
    const packaged = expectDefined(
      catalog.models.find((row) => row.id === flashId),
      "Flash",
    );
    expect(packaged.compat?.defaultThinkingLevel).toBe("high");
    expect(hasProfileDefaultOrigin(packaged.compat)).toBe(false);
    const before = structuredClone(manifest);
    const seeds = Array.from({ length: 100 }, (_, index) => ({ id: `seed-${index}` }));
    const published = await assembleModelCatalogBundle({
      manifests: [
        {
          pluginId: "deepseek",
          manifestPath: loaded.manifestPath,
          manifest,
        },
        {
          pluginId: "seeds",
          manifestPath: "seeds/openclaw.plugin.json",
          manifest: {
            modelCatalog: {
              providers: { anthropic: { models: seeds }, openai: { models: seeds } },
            },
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
});

it("carries the admitted source through the registered catalog to generic thinking", async () => {
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const discovery = discoverOpenClawPlugins({
      rootScope: "bundled",
      bundledRoot: path.join(repoRoot, "extensions"),
      installRecords: {},
    });
    const candidate = expectDefined(
      discovery.candidates.find((entry) => path.resolve(entry.rootDir) === pluginRoot),
      "discovered DeepSeek candidate",
    );
    expect(candidate.origin).toBe("bundled");
    const registry = loadPluginManifestRegistryCore({
      installRecords: {},
      candidates: [candidate],
    });
    const record = expectDefined(
      registry.plugins.find((entry) => entry.id === "deepseek"),
      "admitted DeepSeek manifest",
    );
    const admittedDefaults = expectDefined(record.manifestModelDefaults, "admitted model defaults");
    const defaults = expectDefined(admittedDefaults.deepseek, "DeepSeek defaults");
    const { default: deepseekPlugin } = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: "deepseek", artifactBasename: "index.js" });
    const provider = bindProviderManifestModelDefaults(
      await registerSingleProviderPlugin(deepseekPlugin),
      admittedDefaults,
    );
    const result = await runProviderStaticCatalog({ provider });
    expect(result && "provider" in result).toBe(true);
    if (!result || !("provider" in result)) {
      throw new Error("DeepSeek static catalog missing");
    }
    expect(result.provider.models.map((row) => row.id).toSorted()).toEqual(ids.toSorted());
    expect(defaults.models.map((row) => row.id).toSorted()).toEqual(
      [...expectedProfiles.keys()].toSorted(),
    );
    for (const row of result.provider.models) {
      const modelId = row.id;
      // The colon ties Flash and Vision on prefix length. A hyphen instead
      // selects the Vision template. Neither preview is an admitted model.
      const previews = [`${modelId}:preview`, `${modelId}-preview`];
      const listed = [modelId, ...previews].map((id) => ({ id }));
      const live = buildOpenAICompatibleLiveModels(listed, result.provider);
      expect(live).toHaveLength(3);
      for (const id of previews) {
        const preview = expectDefined(
          live.find((entry) => entry.id === id),
          id,
        );
        expect(preview.compat).toMatchObject({
          defaultThinkingLevel: "high",
          supportsReasoningEffort: true,
          maxTokensField: "max_tokens",
        });
        expect(preview.thinkingLevelMap).toEqual(row.thinkingLevelMap);
        expect(hasProfileDefaultOrigin(preview.compat)).toBe(false);
        const selected = resolveThinkingSelectionForModel({
          provider: "deepseek",
          model: id,
          catalog: [{ ...preview, provider: "deepseek" }],
          agentRuntime: "openclaw",
          preparedModelProfile: prepareThinkingProfileFixture({
            provider: "deepseek",
            modelId: id,
            wireModelId: id,
            level: "low",
          }),
        });
        expect(selected.level).toBe("high");
        expect(selected).not.toHaveProperty("requestedProfileDefault");
      }
      const account = buildOpenAICompatibleLiveModels(
        listed,
        result.provider,
        undefined,
        undefined,
        "account",
      );
      expect(account).toHaveLength(3);
      const profileId = expectDefined(expectedProfiles.get(modelId), modelId);
      const admitted = defaults.models.find((entry) => entry.id === modelId);
      const [source] = captureProfileDefaultSources([admitted?.compat]);
      expect(row.compat?.defaultThinkingLevel).toBe("high");
      expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
      expect(captureProfileDefaultSources([row.compat])[0]).toBe(source);
      for (const id of previews) {
        const preview = expectDefined(
          account.find((entry) => entry.id === id),
          id,
        );
        expect(hasProfileDefaultOrigin(preview.compat)).toBe(false);
      }
      for (const rows of [live, account]) {
        const exact = expectDefined(
          rows.find((entry) => entry.id === modelId),
          modelId,
        );
        expect(exact.compat?.defaultThinkingLevel).toBe("high");
        expect(captureProfileDefaultSources([exact.compat])[0]).toBe(source);
      }
      expect(source).toStrictEqual({
        profileId,
        pluginId: "deepseek",
        providerCatalogEntry: "./provider-discovery.ts",
        packagedProviderCatalogEntry: "./dist/provider-discovery.js",
        provider: "deepseek",
        model: modelId,
        ...(modelId === flashId ? {} : { scope: "catalog" }),
        defaultThinkingLevel: "high",
      });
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
      expect(
        alternate.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning?.level,
      ).toBe("low");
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
    }
  });
});
