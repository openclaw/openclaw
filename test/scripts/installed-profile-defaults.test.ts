import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, expect, it } from "vitest";
import { withAugmentedPluginNpmManifestForPackage } from "../../scripts/lib/plugin-npm-package-manifest.mts";
import { resolvePluginNpmRuntimeBuildPlan } from "../../scripts/lib/plugin-npm-runtime-build.mts";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { PluginInstallRecord } from "../../src/config/types.plugins.js";
import { planEffectiveModelCatalogRows } from "../../src/model-catalog/index.js";
import { discoverOpenClawPlugins } from "../../src/plugins/discovery.js";
import { loadPluginManifestRegistryCore } from "../../src/plugins/manifest-registry.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { buildEffectiveManifestProviderConfig } from "../../src/plugins/provider-catalog.js";
import { hasProfileDefaultOrigin } from "../../src/plugins/provider-manifest-defaults.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeJsonFile } from "../helpers/temp-repo.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function writeModule(root: string, entry: string, source: string) {
  const target = path.resolve(root, entry);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

it("retains the published DeepSeek Flash default in an installed cold catalog", async () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const sourcePackageDir = path.join(repoRoot, "extensions/deepseek");
  const sourcePlan = resolvePluginNpmRuntimeBuildPlan({ repoRoot, packageDir: sourcePackageDir });
  assert(sourcePlan);
  expect(sourcePlan.packageJson.openclaw?.build?.bundledDist).toBe(false);
  assert(typeof sourcePlan.rootPackageJson?.version === "string");
  const hostVersion = sourcePlan.rootPackageJson.version;

  const root = tempDirs.make("openclaw-installed-profile-defaults-");
  const packageDir = path.join(root, "candidate/deepseek");
  const installedRoot = path.join(root, "state/extensions/deepseek");
  const activationKey = `installed-profile-runtime:${root}`;
  const runtimeSource =
    `Reflect.set(globalThis, ${JSON.stringify(activationKey)}, true);\n` +
    'throw new Error("cold catalog must not activate plugin runtime");\n';
  writeJsonFile(path.join(root, "package.json"), {
    name: "openclaw",
    version: hostVersion,
  });
  fs.mkdirSync(packageDir, { recursive: true });
  for (const file of ["package.json", "openclaw.plugin.json"]) {
    fs.copyFileSync(path.join(sourcePackageDir, file), path.join(packageDir, file));
  }
  for (const entry of sourcePlan.sourceEntries) {
    writeModule(packageDir, entry, runtimeSource);
  }
  const params = { repoRoot: root, packageDir, bundleDependencies: false };
  const plan = resolvePluginNpmRuntimeBuildPlan(params);
  assert(plan);
  expect(plan.sourceEntries).toEqual(sourcePlan.sourceEntries);
  for (const entry of plan.runtimeBuildOutputs) {
    writeModule(packageDir, entry, runtimeSource);
  }

  try {
    withAugmentedPluginNpmManifestForPackage(params, ({ packageDir: packedRoot }) => {
      fs.mkdirSync(installedRoot, { recursive: true });
      for (const file of ["package.json", "openclaw.plugin.json"]) {
        fs.copyFileSync(path.join(packedRoot, file), path.join(installedRoot, file));
      }
      fs.cpSync(path.join(packedRoot, "dist"), path.join(installedRoot, "dist"), {
        recursive: true,
      });
    });

    const env = {
      HOME: path.join(root, "home"),
      OPENCLAW_HOME: path.join(root, "home"),
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_DEV_SOURCE_ROOT: root,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS: "1",
      OPENCLAW_VERSION: hostVersion,
    };
    const installRecords: Record<string, PluginInstallRecord> = {
      deepseek: {
        source: "npm",
        spec: "@openclaw/deepseek-provider",
        installPath: installedRoot,
      },
    };
    const config: OpenClawConfig = {
      plugins: { allow: ["deepseek"], entries: { deepseek: { enabled: true } } },
      models: { catalogRefresh: { enabled: false } },
    };
    await using cache = createPluginCache();
    withPluginCache(cache, () => {
      const source = loadPluginManifest(sourcePackageDir);
      const published = loadPluginManifest(installedRoot);
      assert(source.ok && published.ok);
      assert(typeof published.manifest.providerCatalogEntry === "string");
      expect(published.manifest.providerCatalogEntry).toMatch(/^\.\/dist\//u);
      expect(published.manifest.modelCatalog).toEqual(source.manifest.modelCatalog);

      const discovery = discoverOpenClawPlugins({ env, installRecords });
      const registry = loadPluginManifestRegistryCore({ discovery, env, installRecords, config });
      expect(registry.plugins).toHaveLength(1);
      const [installed] = registry.plugins;
      assert(installed);
      expect(installed).toMatchObject({ id: "deepseek", origin: "global", rootDir: installedRoot });
      expect(installed.manifestModelDefaults).toBeUndefined();
      expect(installed.providerDiscoverySource).toBe(
        path.resolve(installedRoot, published.manifest.providerCatalogEntry),
      );

      const { rows } = planEffectiveModelCatalogRows({
        registry,
        config,
        providerFilter: "deepseek",
      });
      expect(
        Object.fromEntries(rows.map((row) => [row.id, row.compat?.defaultThinkingLevel])),
      ).toEqual({
        "deepseek-v4-flash": "high",
        "deepseek-v4-pro": "high",
        "deepseek-v4-flash-vision-exp": "high",
        "deepseek-flash": "high",
      });
      const flash = rows.find((row) => row.id === "deepseek-v4-flash");
      assert(flash);
      expect(flash.compat?.defaultThinkingLevel).toBe("high");
      const provider = buildEffectiveManifestProviderConfig(rows);
      expect(provider?.models.find((row) => row.id === flash.id)?.compat).toEqual(flash.compat);
      const declared = installed.modelCatalog?.providers?.deepseek;
      assert(declared);
      for (const row of [...declared.models, ...rows]) {
        expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
        expect(Object.getOwnPropertySymbols(row.compat ?? {})).toEqual([]);
      }
      expect(
        resolveThinkingSelectionForModel({
          provider: "deepseek",
          model: flash.id,
          agentRuntime: "openclaw",
          catalog: [...rows],
          providerPolicySource: { providers: [] },
        }),
      ).toEqual({ requestedLevel: "high", level: "high", supported: true });
      expect(Reflect.has(globalThis, activationKey)).toBe(false);
    });
  } finally {
    Reflect.deleteProperty(globalThis, activationKey);
  }
});
