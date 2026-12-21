import fs from "node:fs";
import path from "node:path";
import {
  parseRemoteModelCatalogBundle,
  parseRemoteModelCatalogBundleV2,
  parseRemoteModelCatalogBundleV3,
} from "@openclaw/model-catalog-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assembleModelCatalogBundle,
  readModelCatalogManifests,
  runPublishModelCatalog,
} from "../../scripts/publish-model-catalog.mts";
import {
  hasProfileDefaultOrigin,
  prepareProviderManifestModelDefaults,
} from "../../src/plugins/provider-manifest-defaults.js";
import type { ProfileDefaultSource } from "../../src/plugins/provider-manifest-defaults.types.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeJsonFile } from "../helpers/temp-repo.js";

const { associations } = vi.hoisted(() => ({ associations: [] as ProfileDefaultSource[] }));
vi.mock("../../src/plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/plugins/provider-manifest-defaults.generated.js")
  >()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: associations,
}));

const roots = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  associations.push({
    profileId: "fixture/model",
    pluginId: "fixture-owner",
    providerCatalogEntry: "catalog.ts",
    provider: "fixture",
    model: "model",
    defaultThinkingLevel: "high",
  });
});
afterEach(() => {
  associations.length = 0;
  vi.restoreAllMocks();
});

function fixture(compat: unknown = { defaultThinkingLevel: "low", supportsTools: true }) {
  const rootDir = roots.make("catalog-profile-defaults-");
  const manifestPath = path.join(rootDir, "extensions/renamed-directory/openclaw.plugin.json");
  const manifest = {
    id: "fixture-owner",
    providerCatalogEntry: "catalog.ts",
    providers: ["fixture"],
    modelCatalog: {
      providers: {
        fixture: {
          models: [
            {
              id: "model",
              reasoning: true,
              thinkingLevelMap: { low: "low", high: "high" },
              compat,
            },
          ],
        },
      },
    },
  };
  writeJsonFile(manifestPath, manifest);
  const seeds = Array.from({ length: 100 }, (_, index) => ({ id: `seed-${index}` }));
  writeJsonFile(path.join(rootDir, "extensions/seeds/openclaw.plugin.json"), {
    id: "seeds",
    modelCatalog: { providers: { anthropic: { models: seeds }, openai: { models: seeds } } },
  });
  writeJsonFile(path.join(rootDir, "scripts/lib/recommended-models.json"), []);
  const files = ["v1.json", "v2.json", "v3.json"].map((name) => path.join(rootDir, name));
  const assemble = () =>
    assembleModelCatalogBundle({
      manifests: readModelCatalogManifests({ rootDir }),
      generatedAt: 42,
      sourceCommit: "fixture",
    });
  const publish = () =>
    runPublishModelCatalog({
      rootDir,
      now: () => 42,
      sourceCommit: "fixture",
      args: ["--out", files[0]!, "--out-v2", files[1]!, "--out-v3", files[2]!],
      fetchImpl: async () => {
        throw new Error("fixture must not fetch external catalog data");
      },
    });
  return { rootDir, manifest, manifestPath, files, assemble, publish };
}

describe("published profile default values", () => {
  it("uses declared ownership and publishes the YAML scalar in all three formats", async () => {
    const f = fixture();
    const manifests = readModelCatalogManifests({ rootDir: f.rootDir });
    const before = structuredClone(manifests);
    const bundle = await assembleModelCatalogBundle({
      manifests,
      generatedAt: 42,
      sourceCommit: "fixture",
    });
    const model = bundle.providers.fixture!.models[0]!;
    expect(model.compat).toEqual({ defaultThinkingLevel: "high", supportsTools: true });
    expect(model.thinkingLevelMap).toEqual({ low: "low", high: "high" });
    expect(hasProfileDefaultOrigin(model.compat)).toBe(false);
    expect(Object.getOwnPropertySymbols(model.compat!)).toEqual([]);
    expect(manifests).toEqual(before);

    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await f.publish();
    const [first, second, third] = f.files.map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
    const rows = [
      parseRemoteModelCatalogBundle(first).providers.fixture!.models[0]!,
      parseRemoteModelCatalogBundleV2(second).models.find((row) => row.provider === "fixture")!,
      parseRemoteModelCatalogBundleV3(third).models.find((row) => row.provider === "fixture")!,
    ];
    for (const row of rows) {
      expect(row.compat).toEqual(model.compat);
      expect(row.thinkingLevelMap).toEqual(model.thinkingLevelMap);
      expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    }
  });

  it.each(["low", "high", undefined])(
    "preserves a manifest-only scalar of %s in all published formats",
    async (defaultThinkingLevel) => {
      const f = fixture({ defaultThinkingLevel, supportsTools: true });
      writeJsonFile(f.manifestPath, { ...f.manifest, providerCatalogEntry: undefined });
      const [source] = associations.splice(0);
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      await f.publish();
      const original = f.files.map((file) => fs.readFileSync(file, "utf8"));
      associations.push({ ...source!, providerCatalogEntry: undefined });
      await f.publish();
      expect(f.files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(original);
      const published = (await f.assemble()).providers.fixture!.models[0]!;
      expect(published.compat?.defaultThinkingLevel).toBe(defaultThinkingLevel);
      expect(hasProfileDefaultOrigin(published.compat)).toBe(false);
    },
  );

  it.each(["manifest id", "catalog entry", "provider", "model"] as const)(
    "does not project a mismatched %s",
    async (field) => {
      const f = fixture();
      const keys = {
        "manifest id": "pluginId",
        "catalog entry": "providerCatalogEntry",
        provider: "provider",
        model: "model",
      } as const;
      associations[0] = { ...associations[0]!, [keys[field]]: "different" };
      const bundle = await f.assemble();
      expect(bundle.providers.fixture!.models).toHaveLength(1);
      expect(bundle.providers.fixture!.models[0]!.compat?.defaultThinkingLevel).toBe("low");
      expect(bundle.providers).not.toHaveProperty("different");
    },
  );

  it("keeps the first matching association in both runtime and publication", async () => {
    const f = fixture();
    associations.push({
      ...associations[0]!,
      profileId: "fixture/second",
      defaultThinkingLevel: "low",
    });
    const sourcesBefore = structuredClone(associations);
    const modelCatalog = {
      providers: {
        fixture: { models: [{ id: "model", compat: { defaultThinkingLevel: "off" } }] },
      },
    };
    const catalogBefore = structuredClone(modelCatalog);
    const runtime = prepareProviderManifestModelDefaults({
      pluginId: "fixture-owner",
      origin: "bundled",
      providerCatalogEntry: "catalog.ts",
      providerDiscoverySource: "/plugins/fixture-owner/catalog.ts",
      modelCatalog,
    });
    const runtimeLevel =
      runtime.modelCatalog!.providers!.fixture!.models[0]!.compat?.defaultThinkingLevel;
    expect(runtimeLevel).toBe("high");
    const manifests = readModelCatalogManifests({ rootDir: f.rootDir });
    const manifestsBefore = structuredClone(manifests);
    const published = await assembleModelCatalogBundle({
      manifests,
      generatedAt: 42,
      sourceCommit: "fixture",
    });
    expect(published.providers.fixture!.models[0]!.compat?.defaultThinkingLevel).toBe(runtimeLevel);
    expect(modelCatalog).toEqual(catalogBefore);
    expect(manifests).toEqual(manifestsBefore);
    expect(associations).toEqual(sourcesBefore);
  });

  it("does not let a matching manifest apply defaults to another manifest's provider", async () => {
    const f = fixture();
    writeJsonFile(f.manifestPath, { ...f.manifest, modelCatalog: { providers: {} } });
    writeJsonFile(path.join(f.rootDir, "extensions/unrelated/openclaw.plugin.json"), {
      ...f.manifest,
      id: "unrelated",
    });
    expect((await f.assemble()).providers.fixture!.models[0]!.compat?.defaultThinkingLevel).toBe(
      "low",
    );
  });

  it("leaves all serialized formats byte-identical when the table has no applicable association", async () => {
    const f = fixture();
    associations.length = 0;
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await f.publish();
    const withoutAssociations = f.files.map((file) => fs.readFileSync(file, "utf8"));
    associations.push({
      profileId: "unrelated/model",
      pluginId: "unrelated",
      providerCatalogEntry: "catalog.ts",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "high",
    });
    await f.publish();
    expect(f.files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(withoutAssociations);
  });

  it("rejects an invalid raw compat value before a matching default could replace it", async () => {
    const f = fixture(null);
    await expect(f.assemble()).rejects.toThrow();
  });
});
