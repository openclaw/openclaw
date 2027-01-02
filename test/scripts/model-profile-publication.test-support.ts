import fs from "node:fs";
import path from "node:path";
import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { afterEach, assert, expect } from "vitest";
import {
  parseRemoteModelCatalogBundle,
  parseRemoteModelCatalogBundleV2,
  parseRemoteModelCatalogBundleV3,
} from "../../packages/model-catalog-core/src/remote-catalog-bundle.js";
import {
  resolveAugmentedPluginNpmManifest,
  withAugmentedPluginNpmManifestForPackage,
} from "../../scripts/lib/plugin-npm-package-manifest.mts";
import { resolvePluginNpmRuntimeBuildPlan } from "../../scripts/lib/plugin-npm-runtime-build.mts";
import {
  assembleModelCatalogBundle,
  assembleVersionedModelCatalogBundle,
  serializeModelCatalogBundle,
  serializeVersionedModelCatalogBundle,
} from "../../scripts/publish-model-catalog.mts";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { PluginInstallRecord } from "../../src/config/types.plugins.js";
import { planEffectiveModelCatalogRows } from "../../src/model-catalog/index.js";
import { discoverOpenClawPlugins } from "../../src/plugins/discovery.js";
import { loadPluginManifestRegistryCore } from "../../src/plugins/manifest-registry.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { buildEffectiveManifestProviderConfig } from "../../src/plugins/provider-catalog.js";
import {
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../src/plugins/provider-manifest-defaults.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeJsonFile } from "../helpers/temp-repo.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repoRoot = path.resolve(import.meta.dirname, "../..");

type ProfileCatalog = {
  pluginDir: string;
  provider: string;
  modelId: string;
  providerCatalogEntry?: string | null;
  pluginId?: string;
  expectedDefaults: Readonly<Record<string, string | undefined>>;
  installedProviders?: readonly string[];
  installedProfiles: Readonly<Record<string, string>>;
  alternate: "off" | "low" | "high";
  effectiveAlternate?: "low" | "max";
};

type ProfileRow = { id: string; compat?: { defaultThinkingLevel?: string } };

function expectNoPrivateMarkers(value: unknown): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  expect(Object.getOwnPropertySymbols(value)).toEqual([]);
  for (const child of Object.values(value)) {
    expectNoPrivateMarkers(child);
  }
}

export async function expectPublishedProfileDefaults(
  params: (
    | ProfileCatalog
    | (Pick<
        ProfileCatalog,
        "pluginDir" | "provider" | "modelId" | "providerCatalogEntry" | "expectedDefaults"
      > & { bundled: true; profileId: string })
  ) &
    ({ profileFile: string } | { profileSource: "compiled" }),
): Promise<void> {
  const root = path.join(repoRoot, "extensions", params.pluginDir);
  const sourceBytes = fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8");
  const raw: unknown = JSON.parse(sourceBytes);
  assert(isRecord(raw));
  const rawBefore = structuredClone(raw);
  const level = expectDefined(params.expectedDefaults[params.modelId], "expected profile default");
  const profileId =
    "bundled" in params ? params.profileId : params.installedProfiles[params.modelId];
  if ("profileFile" in params) {
    const profile = parseAgentProfileV2Yaml(
      fs.readFileSync(path.join(root, params.profileFile), "utf8"),
    );
    expect(profile.spec.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level });
    expect(`${profile.metadata.namespace}/${profile.metadata.name}`).toBe(profileId);
  } else {
    const {
      modelProfile: { resolved },
    } = prepareCandidateModelProfile({
      provider: params.provider,
      modelId: params.modelId,
      wireModelId: params.modelId,
      runtime: "openclaw",
    });
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level });
  }
  await using referenceCache = createPluginCache();
  const reference = withPluginCache(referenceCache, () => loadPluginManifest(root));
  assert(reference.ok);
  const before = reference.manifest;
  await using cache = createPluginCache();
  const checkInstalledRows = await withPluginCache(cache, async () => {
    const loaded = loadPluginManifest(root);
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    const { manifest, manifestPath } = loaded;
    expect(manifest).not.toBe(before);
    expect(manifest.modelCatalog).not.toBe(before.modelCatalog);
    const models = expectDefined(before.modelCatalog?.providers?.[params.provider]?.models, "rows");
    const target = expectDefined(
      models.find(({ id }) => id === params.modelId),
      "profile row",
    );
    expect(target.compat?.defaultThinkingLevel).toBe(level);
    const expectedCompat = Object.fromEntries(models.map(({ id, compat }) => [id, compat]));
    const checkRows = (rows: readonly ProfileRow[]) => {
      expect(rows.map(({ id }) => id).toSorted()).toEqual(
        Object.keys(params.expectedDefaults).toSorted(),
      );
      expect(
        Object.fromEntries(rows.map(({ id, compat }) => [id, compat?.defaultThinkingLevel])),
      ).toStrictEqual(params.expectedDefaults);
      expect(Object.fromEntries(rows.map(({ id, compat }) => [id, compat]))).toStrictEqual(
        expectedCompat,
      );
      for (const row of rows) {
        expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
        expect(Object.getOwnPropertySymbols(row.compat ?? {})).toEqual([]);
      }
    };
    const checkPublicManifest = (value: Record<string, unknown>) => {
      expect(value.id).toBe(manifest.id);
      if (params.providerCatalogEntry === null) {
        expect(value).not.toHaveProperty("providerCatalogEntry");
        expect(value).not.toHaveProperty("providerDiscoverySource");
      } else if (value === raw) {
        expect(value.providerCatalogEntry).toEqual(
          params.providerCatalogEntry ?? expect.stringMatching(/\S/u),
        );
      } else {
        expect(value.providerCatalogEntry).toMatch(/^\.\/dist\//u);
      }
      expect(value.modelCatalog).toStrictEqual(rawBefore.modelCatalog);
      assert(isRecord(value.modelCatalog) && isRecord(value.modelCatalog.providers));
      const provider = value.modelCatalog.providers[params.provider];
      assert(isRecord(provider) && Array.isArray(provider.models));
      const selected = provider.models.find(
        (row: unknown) => isRecord(row) && row.id === params.modelId,
      );
      expect(selected).toHaveProperty("compat.defaultThinkingLevel", level);
      const catalog = expectDefined(
        normalizeModelCatalog(value.modelCatalog, { ownedProviders: new Set(manifest.providers) }),
        "public model catalog",
      );
      checkRows(expectDefined(catalog.providers?.[params.provider]?.models, "public rows"));
      expectNoPrivateMarkers(value);
    };
    checkRows(models);
    checkPublicManifest(raw);
    // Plugins shipped only with the host publish a model catalog but have
    // no separate npm runtime or installed-plugin admission path.
    const bundled = "bundled" in params;
    if (bundled) {
      const pkg: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
      expect(pkg).toHaveProperty("private", true);
      expect(pkg).not.toHaveProperty("openclaw.build.bundledDist", false);
    }
    const packaged = bundled
      ? undefined
      : expectDefined(
          resolveAugmentedPluginNpmManifest({ repoRoot, packageDir: root }).manifest,
          "package manifest",
        );
    const packageBefore = structuredClone(packaged);
    const packageBytes = JSON.stringify(packaged);
    if (packaged) {
      checkPublicManifest(packaged);
      const serializedPackage: unknown = JSON.parse(packageBytes);
      assert(isRecord(serializedPackage));
      checkPublicManifest(serializedPackage);
    }
    const seeds = Array.from({ length: 100 }, (_, index) => ({ id: `seed-${index}` }));
    const published = await assembleModelCatalogBundle({
      manifests: [
        { pluginId: manifest.id, manifestPath, manifest },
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
    checkRows(expectDefined(published.providers[params.provider], "published provider").models);
    const payload = parseRemoteModelCatalogBundle(
      JSON.parse(serializeModelCatalogBundle(published)),
    );
    checkRows(expectDefined(payload.providers[params.provider], "serialized provider").models);
    for (const version of [2, 3] as const) {
      const bundle = await assembleVersionedModelCatalogBundle(
        published,
        new WeakMap(),
        undefined,
        [],
        {},
        version,
      );
      checkRows(bundle.models.filter((row) => row.provider === params.provider));
      const serialized: unknown = JSON.parse(serializeVersionedModelCatalogBundle(bundle));
      const parsed =
        version === 2
          ? parseRemoteModelCatalogBundleV2(serialized)
          : parseRemoteModelCatalogBundleV3(serialized);
      checkRows(parsed.models.filter((row) => row.provider === params.provider));
    }
    expectNoPrivateMarkers(manifest);
    expect(manifest).toStrictEqual(before);
    expect(packaged).toStrictEqual(packageBefore);
    expect(JSON.stringify(packaged)).toBe(packageBytes);
    expect(raw).toStrictEqual(rawBefore);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(sourceBytes);
    return checkRows;
  });
  if (!("bundled" in params)) {
    await expectInstalledProfileDefault({ ...params, level, checkInstalledRows });
  }
}

function writeModule(root: string, entry: string, source: string) {
  const target = path.resolve(root, entry);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

async function expectInstalledProfileDefault({
  pluginDir,
  provider: providerId,
  providerCatalogEntry,
  pluginId: expectedPluginId,
  installedProviders = [providerId],
  installedProfiles,
  expectedDefaults,
  alternate,
  effectiveAlternate,
  modelId,
  level,
  checkInstalledRows,
}: ProfileCatalog & {
  level: string;
  checkInstalledRows: (rows: readonly ProfileRow[]) => void;
}): Promise<void> {
  const sourcePackageDir = path.join(repoRoot, "extensions", pluginDir);
  const sourcePlan = resolvePluginNpmRuntimeBuildPlan({ repoRoot, packageDir: sourcePackageDir });
  assert(sourcePlan);
  expect(sourcePlan.packageJson.openclaw?.build?.bundledDist).toBe(false);
  assert(typeof sourcePlan.rootPackageJson?.version === "string");
  const hostVersion = sourcePlan.rootPackageJson.version;
  const pluginId = sourcePlan.manifest.id;
  const spec = sourcePlan.packageJson.name;
  assert(typeof pluginId === "string" && typeof spec === "string");
  expect(pluginId).toBe(expectedPluginId ?? providerId);
  expect(sourcePlan.manifest.providers).toContain(providerId);

  const root = tempDirs.make("openclaw-installed-profile-defaults-");
  const packageDir = path.join(root, "candidate", pluginDir);
  const installedRoot = path.join(root, "state/extensions", pluginId);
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
    const installRecord: PluginInstallRecord = {
      source: "npm",
      spec,
      installPath: installedRoot,
    };
    const installRecords = { [pluginId]: installRecord };
    const config: OpenClawConfig = {
      plugins: { allow: [pluginId], entries: { [pluginId]: { enabled: true } } },
      models: { catalogRefresh: { enabled: false } },
    };
    await using cache = createPluginCache();
    withPluginCache(cache, () => {
      const source = loadPluginManifest(sourcePackageDir);
      const published = loadPluginManifest(installedRoot);
      assert(source.ok && published.ok);
      expect(published.manifest.modelCatalog).toEqual(source.manifest.modelCatalog);

      const discovery = discoverOpenClawPlugins({ env, installRecords });
      const registry = loadPluginManifestRegistryCore({ discovery, env, installRecords, config });
      expect(registry.plugins).toHaveLength(1);
      const [installed] = registry.plugins;
      assert(installed);
      expect(installed).toMatchObject({ id: pluginId, origin: "global", rootDir: installedRoot });
      expect(installed.trust?.reason).toBe("trusted-official");
      const admitted = installed.manifestModelDefaults?.[providerId];
      assert(admitted);
      expect(Object.keys(installed.manifestModelDefaults ?? {}).toSorted()).toEqual(
        installedProviders.toSorted(),
      );
      const models = Object.keys(installedProfiles).map((id) => ({
        id,
        compat: { defaultThinkingLevel: expectDefined(expectedDefaults[id], id) },
      }));
      const byId = (a: ProfileRow, b: ProfileRow) => a.id.localeCompare(b.id);
      expect(structuredClone(admitted.models).toSorted(byId)).toStrictEqual(models.toSorted(byId));
      if (providerCatalogEntry === null) {
        expect(source.manifest.providerCatalogEntry).toBeUndefined();
        expect(published.manifest.providerCatalogEntry).toBeUndefined();
        expect(installed.providerDiscoverySource).toBeUndefined();
      } else {
        expect(source.manifest.providerCatalogEntry).toBe("./provider-discovery.ts");
        assert(typeof published.manifest.providerCatalogEntry === "string");
        expect(published.manifest.providerCatalogEntry).toBe("./dist/provider-discovery.js");
        expect(installed.providerDiscoverySource).toBe(
          path.resolve(installedRoot, published.manifest.providerCatalogEntry),
        );
      }

      const { rows } = planEffectiveModelCatalogRows({
        registry,
        config,
        providerFilter: providerId,
      });
      const target = rows.find((row) => row.id === modelId);
      assert(target);
      expect(target.compat?.defaultThinkingLevel).toBe(level);
      const provider = buildEffectiveManifestProviderConfig(rows);
      expect(provider?.models.find((row) => row.id === target.id)?.compat).toEqual(target.compat);
      assert(provider);
      const declared = installed.modelCatalog?.providers?.[providerId];
      assert(declared);
      expect(structuredClone(declared)).toStrictEqual(
        source.manifest.modelCatalog?.providers?.[providerId],
      );
      for (const projection of [declared.models, rows, provider.models]) {
        checkInstalledRows(structuredClone(projection));
      }
      for (const projection of [admitted.models, declared.models, rows, provider.models]) {
        for (const row of projection) {
          const profileId = installedProfiles[row.id];
          if (!profileId) {
            expect(Object.getOwnPropertySymbols(row.compat ?? {})).toEqual([]);
            continue;
          }
          expect(captureProfileDefaultSources([row.compat])).toStrictEqual([
            {
              profileId,
              scope: "catalog",
              provider: providerId,
              pluginId,
              model: row.id,
              defaultThinkingLevel: expectedDefaults[row.id],
              ...(providerCatalogEntry === null
                ? {}
                : {
                    providerCatalogEntry: "./provider-discovery.ts",
                    packagedProviderCatalogEntry: "./dist/provider-discovery.js",
                  }),
            },
          ]);
        }
      }
      const selection = {
        provider: providerId,
        model: target.id,
        agentRuntime: "openclaw",
        catalog: [...rows],
        providerPolicySource: { providers: [] },
      };
      const fromCatalog = { requestedLevel: level, level, supported: true };
      expect(resolveThinkingSelectionForModel(selection)).toStrictEqual(fromCatalog);
      expect(alternate).not.toBe(level);
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider: providerId,
        modelId,
        wireModelId: modelId,
        level: alternate,
      });
      expect(
        resolveThinkingSelectionForModel({ ...selection, preparedModelProfile }),
      ).toStrictEqual({
        requestedLevel: alternate,
        level: effectiveAlternate ?? alternate,
        supported: effectiveAlternate === undefined,
        requestedProfileDefault: true,
      });
      for (const records of [{}, { [pluginId]: { ...installRecord, installPath: packageDir } }]) {
        const untrusted = loadPluginManifestRegistryCore({
          discovery,
          env,
          installRecords: records,
          config,
        });
        const [fallback] = untrusted.plugins;
        assert(fallback);
        expect(fallback.manifestModelDefaults).toBeUndefined();
        const planned = planEffectiveModelCatalogRows({
          registry: untrusted,
          config,
          providerFilter: providerId,
        });
        checkInstalledRows(planned.rows);
        expect(
          resolveThinkingSelectionForModel({
            ...selection,
            catalog: [...planned.rows],
            preparedModelProfile,
          }),
        ).toStrictEqual(fromCatalog);
      }
      expect(Reflect.has(globalThis, activationKey)).toBe(false);
    });
  } finally {
    Reflect.deleteProperty(globalThis, activationKey);
  }
}
