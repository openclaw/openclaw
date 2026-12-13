import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseRemoteModelCatalogBundle,
  parseRemoteModelCatalogBundleV2,
  type RemoteModelCatalogBundle,
} from "@openclaw/model-catalog-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assembleVersionedModelCatalogBundle,
  parsePublishModelCatalogArgs,
  projectRecommendedModels,
  runPublishModelCatalog,
  serializeModelCatalogBundle,
  serializeVersionedModelCatalogBundle,
} from "../../scripts/publish-model-catalog.mts";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fixtureRoot(videoOnlySeeds = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-catalog-v2-"));
  roots.push(root);
  const dir = path.join(root, "extensions", "fixture");
  fs.mkdirSync(dir, { recursive: true });
  const seeds = Array.from({ length: 100 }, (_, index) => ({ id: `seed-${index}` }));
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      providers: [
        "anthropic",
        "openai",
        "fixture-native",
        "gateway",
        "mygate",
        "openrouter",
        "moonshot",
      ],
      modelCatalog: {
        modelsDev: { "fixture-native": "upstream" },
        providers: {
          anthropic: {
            defaultModel: "video-only",
            defaultUtilityModel: "video-only",
            // Retired manifest authoring field: ignored, never published.
            recommendedModels: ["seed-0"],
            models: [
              ...seeds.map((model, index) =>
                index < videoOnlySeeds
                  ? { id: model.id, input: ["video"] }
                  : index === 0
                    ? {
                        ...model,
                        input: ["text", "image", "video", "document"],
                        cost: { input: 0.5 },
                      }
                    : model,
              ),
              { id: "video-only", input: ["video"] },
            ],
          },
          openai: {
            defaultModel: "seed-0",
            models: seeds,
          },
          "fixture-native": {
            models: [
              { id: "free", cost: { input: 9, output: 9 } },
              { id: "paid" },
              { id: "withdrawn", cost: { input: 8, output: 8 } },
            ],
          },
        },
      },
      modelPricing: {
        providers: {
          "fixture-native": { openCode: { provider: "upstream" } },
          // Bills the vendor's rate (like Cloudflare Unified Billing): no list of its own.
          gateway: { modelsDev: { passthroughProviderModel: true }, liteLLM: false },
          // Publishes its own price list (like Vercel or Kilo).
          mygate: { modelsDev: { provider: "mygate-md", passthroughProviderModel: true } },
          openrouter: { openRouter: { provider: "openrouter" }, modelsDev: false, liteLLM: false },
          // models.dev names this vendor differently from its OpenClaw provider.
          moonshot: { modelsDev: { provider: "moonshotai" } },
        },
      },
    }),
  );
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "scripts", "lib", "recommended-models.json"),
    JSON.stringify(["seed-2", "paid", "seed-0", "video-only"]),
  );
  return root;
}

function fixtureFetch() {
  return vi.fn<typeof fetch>(async (url) => {
    if (url === "https://models.opencode.ai/api.json") {
      return Response.json({
        upstream: {
          id: "upstream",
          models: {
            free: { id: "free", cost: { input: 0, output: 0 } },
            paid: { id: "paid", cost: { input: 2, output: 3 } },
            extra: { id: "extra", cost: { input: 5, output: 6 } },
            "hydrated-video-only": {
              id: "hydrated-video-only",
              tool_call: true,
              modalities: { input: ["video"], output: ["text"] },
              limit: { context: 128000, output: 32000 },
              cost: { input: 1, output: 2 },
            },
          },
        },
        openai: {
          id: "openai",
          models: { "seed-1": { id: "seed-1", cost: { input: 4, output: 20 } } },
        },
        "mygate-md": {
          id: "mygate-md",
          models: { "openai/seed-1": { id: "openai/seed-1", cost: { input: 3, output: 9 } } },
        },
        moonshotai: {
          id: "moonshotai",
          models: { "kimi-k3": { id: "kimi-k3", cost: { input: 3, output: 15 } } },
        },
      });
    }
    if (url === "https://openrouter.ai/api/v1/models") {
      // OpenRouter runs a 50% promotion on OpenAI's model.
      return Response.json({
        data: [
          { id: "vendorx/model-a", pricing: { prompt: "0.000002", completion: "0.000004" } },
          { id: "openai/seed-1", pricing: { prompt: "0.000002", completion: "0.00001" } },
        ],
      });
    }
    return Response.json({ data: [] });
  });
}

function pairFixture(existing = true) {
  const rootDir = fixtureRoot();
  const outputs: [string, string] = [
    path.join(rootDir, "v1/catalog.json"),
    path.join(rootDir, "v2/catalog.json"),
  ];
  outputs.forEach((file, index) => {
    fs.mkdirSync(path.dirname(file));
    if (existing) {
      fs.writeFileSync(file, `previous v${index + 1}`);
    }
  });
  const run = () =>
    runPublishModelCatalog({
      rootDir,
      sourceCommit: "fixture",
      now: () => 42,
      fetchImpl: fixtureFetch(),
      args: ["--out", outputs[0], "--out-v2", outputs[1]],
    });
  const recovery = (index: number) => {
    const output = outputs[index];
    if (!output) {
      throw new Error("fixture output index is invalid");
    }
    const parent = path.dirname(output);
    return fs
      .readdirSync(parent)
      .filter((name) => name.startsWith(".catalog-pair-"))
      .map((name) => path.join(parent, name));
  };
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const warnings = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return { outputs, run, recovery, warnings };
}

describe("publish model catalog v2", () => {
  it.each([
    { existing: true, linked: false },
    { existing: true, linked: true },
    { existing: false, linked: true },
  ])(
    "publishes the pair and cleans only owned recovery (existing=$existing linked=$linked)",
    async ({ existing, linked }) => {
      const fixture = pairFixture(existing);
      const parent = path.dirname(fixture.outputs[0]);
      const parentMode = fs.statSync(parent).mode;
      fs.writeFileSync(path.join(parent, "unrelated"), "preserve");
      const targets = fixture.outputs.map((file, index) => {
        if (!linked) {
          return { file, target: file, link: undefined };
        }
        const target = path.join(`${path.dirname(file)}-target`, "catalog.json");
        fs.mkdirSync(path.dirname(target));
        if (existing) {
          fs.renameSync(file, target);
        }
        // A symlink/.. parent must resolve on disk, not collapse lexically.
        if (index === 0) {
          fs.mkdirSync(path.join(path.dirname(target), "nested"));
          fs.symlinkSync(path.join(path.dirname(target), "nested"), `${file}.parent`, "dir");
        }
        const link = index === 0 ? "catalog.json.parent/../catalog.json" : `${file}.link`;
        if (index === 1) {
          fs.symlinkSync(target, link);
        }
        fs.symlinkSync(link, file);
        return { file, target, link };
      });
      await expect(fixture.run()).resolves.toMatchObject({ wrote: true });
      targets.forEach(({ file, target, link }, index) => {
        expect(fs.lstatSync(file).isSymbolicLink()).toBe(linked);
        if (link) {
          expect(fs.readlinkSync(file)).toBe(link);
        }
        expect(JSON.parse(fs.readFileSync(target, "utf8")).schemaVersion).toBe(index + 1);
        expect(fs.readFileSync(file)).toEqual(fs.readFileSync(target));
        expect(
          fs.readdirSync(path.dirname(target)).filter((name) => name.startsWith(".catalog-pair-")),
        ).toEqual([]);
      });
      expect(fs.statSync(parent).mode).toBe(parentMode);
      expect(fs.readFileSync(path.join(parent, "unrelated"), "utf8")).toBe("preserve");
    },
  );

  it.each([true, false])("rejects two links to one target (existing=%s)", async (existing) => {
    const fixture = pairFixture(false);
    const target = path.join(path.dirname(fixture.outputs[0]), "target.json");
    if (existing) {
      fs.writeFileSync(target, "original");
    }
    fixture.outputs.forEach((file) => fs.symlinkSync(target, file));
    await expect(fixture.run()).rejects.toThrow("must name different files");
    expect(fs.existsSync(target)).toBe(existing);
    if (existing) {
      expect(fs.readFileSync(target, "utf8")).toBe("original");
    }
    fixture.outputs.forEach((file, index) => {
      expect(fs.readlinkSync(file)).toBe(target);
      expect(fixture.recovery(index)).toEqual([]);
    });
  });

  it.each([
    { phase: "parent", error: /EEXIST|ENOTDIR/u },
    { phase: "prepare", error: "fixture second prepare ENOSPC" },
    { phase: "publish", error: "fixture publication write ENOSPC" },
  ])("preserves outputs and recovery on second-output $phase failure", async ({ phase, error }) => {
    const fixture = pairFixture();
    if (phase === "parent") {
      fs.unlinkSync(fixture.outputs[1]);
      fs.rmdirSync(path.dirname(fixture.outputs[1]));
      fs.writeFileSync(path.dirname(fixture.outputs[1]), "not a directory");
    } else {
      const write = fs.writeFileSync;
      vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
        if (
          typeof file === (phase === "prepare" ? "number" : "string") &&
          typeof data === "string" &&
          data.includes('"schemaVersion": 2')
        ) {
          write(file, "partial", options);
          throw new Error(String(error));
        }
        return write(file, data, options);
      });
    }
    await expect(fixture.run()).rejects.toThrow(error);
    if (phase === "publish") {
      expect(JSON.parse(fs.readFileSync(fixture.outputs[0], "utf8")).schemaVersion).toBe(1);
      expect(fixture.recovery(0)).toHaveLength(1);
      expect(fixture.recovery(1)).toHaveLength(1);
    } else {
      expect(fs.readFileSync(fixture.outputs[0], "utf8")).toBe("previous v1");
      expect(fixture.recovery(0)).toEqual([]);
      if (phase === "prepare") {
        expect(fixture.recovery(1)).toEqual([]);
      }
    }
    if (phase !== "parent") {
      expect(fs.readFileSync(fixture.outputs[1], "utf8")).toBe("previous v2");
    }
  });

  it.each([false, true])(
    "retains old/new recovery on a second rename failure (existing=%s)",
    async (existing) => {
      const fixture = pairFixture(existing);
      const rename = fs.promises.rename;
      vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
        if (destination === fixture.outputs[1]) {
          throw new Error("fixture second rename EIO");
        }
        return rename(source, destination);
      });
      await expect(fixture.run()).rejects.toThrow("Recovery retained:");
      expect(JSON.parse(fs.readFileSync(fixture.outputs[0], "utf8")).schemaVersion).toBe(1);
      if (existing) {
        expect(fs.readFileSync(fixture.outputs[1], "utf8")).toBe("previous v2");
      } else {
        expect(fs.existsSync(fixture.outputs[1])).toBe(false);
      }
      fixture.outputs.forEach((file, index) => {
        const dirs = fixture.recovery(index);
        expect(dirs).toHaveLength(1);
        const [dir] = dirs;
        if (!dir) {
          throw new Error("fixture recovery is missing");
        }
        expect(JSON.parse(fs.readFileSync(path.join(dir, "next.json"), "utf8")).schemaVersion).toBe(
          index + 1,
        );
        const note = fs.readFileSync(path.join(dir, "RECOVERY.txt"), "utf8");
        expect(note).toContain(file);
        expect(note).toContain(fixture.outputs[1 - index]);
        if (existing) {
          expect(fs.readFileSync(path.join(dir, "previous.json"), "utf8")).toBe(
            `previous v${index + 1}`,
          );
        } else {
          expect(note).toContain("was absent");
          expect(fs.existsSync(path.join(dir, "previous.json"))).toBe(false);
        }
      });
    },
  );

  it("reports cleanup failure without rejecting a successfully published pair", async () => {
    const fixture = pairFixture();
    const remove = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file).includes(".catalog-pair-")) {
        throw new Error("fixture cleanup EACCES");
      }
      remove(file, options);
    });
    await expect(fixture.run()).resolves.toMatchObject({ wrote: true });
    fixture.outputs.forEach((file, index) => {
      expect(JSON.parse(fs.readFileSync(file, "utf8")).schemaVersion).toBe(index + 1);
      expect(fixture.recovery(index)).toHaveLength(1);
    });
    expect(fixture.warnings.mock.calls.flat().join("")).toContain(
      "pair published; recovery cleanup failed",
    );
  });

  it("adds an explicit second output while keeping --out as v1", () => {
    expect(parsePublishModelCatalogArgs(["--out", "v1.json", "--out-v2", "v2.json"])).toEqual({
      dryRun: false,
      pricing: false,
      skipOversizedV1: false,
      allowShrink: false,
      previous: {},
      out: "v1.json",
      outV2: "v2.json",
    });
    expect(() => parsePublishModelCatalogArgs(["--out-v2", "v2.json"])).toThrow("provide --out");
    expect(() => parsePublishModelCatalogArgs(["--out", "v1.json", "--out-v2"])).toThrow(
      "requires a value",
    );
  });

  it("projects only metadata rows with partial costs, tiers, and native tuple identity", async () => {
    const bundle: RemoteModelCatalogBundle = {
      schemaVersion: 1,
      generatedAt: 1,
      sourceCommit: "fixture",
      minVersion: "2026.7.0",
      providers: {
        alpha: {
          models: [
            { id: "vendor/model", cost: { input: 2 } },
            { id: "zero", cost: { input: 0, output: 0 } },
            {
              id: "tier",
              cost: {
                tieredPricing: [{ input: 3, output: 4, cacheRead: 0, cacheWrite: 0, range: [0] }],
              },
            },
          ],
        },
        beta: { models: [{ id: "vendor/model" }] },
      },
      pricing: { "alpha/extra": { input: 9, output: 9 } },
    };
    const before = serializeModelCatalogBundle(bundle);
    const v2 = await assembleVersionedModelCatalogBundle(bundle, new WeakMap());
    expect(v2.models).toHaveLength(4);
    expect(v2.models[0]).toMatchObject({
      id: "vendor/model",
      provider: "alpha",
      pricing: { status: "known", input: 2 },
    });
    expect(v2.models[0]?.pricing).not.toHaveProperty("source");
    expect(v2.models[0]?.pricing).not.toHaveProperty("output");
    expect(v2.models[1]?.pricing).toEqual({ status: "unknown" });
    expect(v2.models[2]?.pricing).toMatchObject({
      status: "known",
      tieredPricing: bundle.providers.alpha?.models[2]?.cost?.tieredPricing,
    });
    expect(v2.models[3]).toMatchObject({
      id: "vendor/model",
      provider: "beta",
      pricing: { status: "unknown" },
    });
    expect(v2).not.toHaveProperty("pricing");
    expect(v2).not.toHaveProperty("minVersion");
    expect(serializeModelCatalogBundle(bundle)).toBe(before);
    const serialized = serializeVersionedModelCatalogBundle(v2);
    const parsed = parseRemoteModelCatalogBundleV2(JSON.parse(serialized));
    expect(parsed.models).toHaveLength(4);
    expect(Object.keys(JSON.parse(serialized).models[0]).slice(0, 2)).toEqual(["id", "provider"]);
    expect(serializeVersionedModelCatalogBundle({ ...v2, models: v2.models.toReversed() })).toBe(
      serialized,
    );
  });

  it.each([
    {
      paired: false,
      videoOnlySeeds: 5,
      error: "catalog model count 198 is below required floor 200",
    },
    {
      paired: true,
      videoOnlySeeds: 5,
      error: "catalog model count 198 is below required floor 200",
    },
    {
      paired: true,
      videoOnlySeeds: 100,
      error: "catalog must include anthropic and openai providers",
    },
  ])(
    "preserves published files when modality filtering breaks completeness: $paired/$videoOnlySeeds",
    async ({ paired, videoOnlySeeds, error }) => {
      const rootDir = fixtureRoot(videoOnlySeeds);
      const outputs = paired ? ["v1.json", "v2.json"] : ["v1.json"];
      for (const output of outputs) {
        fs.writeFileSync(path.join(rootDir, output), "previous catalog");
      }
      await expect(
        runPublishModelCatalog({
          rootDir,
          sourceCommit: "fixture",
          now: () => 42,
          fetchImpl: fixtureFetch(),
          args: ["--out", "v1.json", ...(paired ? ["--out-v2", "v2.json"] : [])],
        }),
      ).rejects.toThrow(error);
      for (const output of outputs) {
        expect(fs.readFileSync(path.join(rootDir, output), "utf8")).toBe("previous catalog");
      }
    },
  );

  it("writes paired catalogs compatible with released input schemas, preserving prices", async () => {
    const rootDir = fixtureRoot();
    const fetchImpl = fixtureFetch();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await runPublishModelCatalog({
      rootDir,
      fetchImpl,
      now: () => 42,
      sourceCommit: "fixture",
      args: ["--pricing", "--out", "v1/catalog.json", "--out-v2", "v2/catalog.json"],
    });
    const v1 = parseRemoteModelCatalogBundle(
      JSON.parse(fs.readFileSync(path.join(rootDir, "v1/catalog.json"), "utf8")),
    );
    const v2 = parseRemoteModelCatalogBundleV2(
      JSON.parse(fs.readFileSync(path.join(rootDir, "v2/catalog.json"), "utf8")),
    );
    expect(v1.generatedAt).toBe(v2.generatedAt);
    expect(v1.sourceCommit).toBe(v2.sourceCommit);
    expect(v1.minVersion).toBe("2026.7.0");
    expect(v1.providers.anthropic?.models[0]?.input).toEqual(["text", "image", "document"]);
    expect(v1.providers.anthropic?.models.some((model) => model.id === "video-only")).toBe(false);
    expect(v2.models.some((model) => model.id === "video-only")).toBe(false);
    expect(
      v1.providers["fixture-native"]?.models.some((model) => model.id === "hydrated-video-only"),
    ).toBe(false);
    expect(v2.models.some((model) => model.id === "hydrated-video-only")).toBe(false);
    for (const provider of [v1.providers.anthropic, v2.providers.anthropic]) {
      expect(provider).not.toHaveProperty("defaultModel");
      expect(provider).not.toHaveProperty("defaultUtilityModel");
    }
    expect(
      v2.models.find((model) => model.provider === "anthropic" && model.id === "seed-0")?.input,
    ).toEqual(["text", "image", "document"]);
    for (const model of [
      ...Object.values(v1.providers).flatMap((provider) => provider.models),
      ...v2.models,
    ]) {
      expect(
        model.input?.every((input) => ["text", "image", "document"].includes(input)) ?? true,
      ).toBe(true);
    }
    expect(v2.models).toHaveLength(203);
    expect(v2.providers.openai?.defaultModel).toBe("seed-0");
    expect(v2.providers.openai?.recommendedModels).toEqual(["seed-2"]);
    expect(v2.providers.anthropic?.recommendedModels).toEqual(["seed-2"]);
    expect(v2.providers["fixture-native"]?.recommendedModels).toEqual(["paid"]);
    expect(v1.providers.anthropic).not.toHaveProperty("recommendedModels");
    expect(
      v2.models.find((model) => model.provider === "anthropic" && model.id === "seed-0")?.pricing,
    ).toEqual({
      status: "known",
      currency: "USD",
      unit: "million_tokens",
      input: 0.5,
      source: "manifest",
    });
    expect(v2.models.find((model) => model.id === "free")?.pricing).toMatchObject({
      status: "known",
      input: 0,
      output: 0,
      source: "openCode",
    });
    expect(v2.models.find((model) => model.id === "paid")?.pricing).toMatchObject({
      status: "known",
      input: 2,
      output: 3,
      source: "openCode",
    });
    expect(v2.models.find((model) => model.id === "withdrawn")?.pricing).toEqual({
      status: "unavailable",
      source: "openCode",
    });
    expect(v1.pricing?.["fixture-native/extra"]).toBeDefined();
    expect(v2.models.some((model) => model.id === "extra")).toBe(false);
    // Each route is priced from the list of whoever bills it (OpenRouter's 50% promotion).
    expect(
      v2.models.find((model) => model.provider === "openai" && model.id === "seed-1")?.pricing,
    ).toMatchObject({ status: "known", input: 4, output: 20, source: "modelsDev" });
    expect(v2.upstreamPricing?.["openai/seed-1"]).toMatchObject({
      input: 4,
      output: 20,
      source: "modelsDev",
      passthroughOnly: true,
    });
    expect(v2.providerPricing?.["openrouter/openai/seed-1"]).toMatchObject({
      input: 2,
      output: 10,
      source: "openRouter",
    });
    expect(v2.providerPricing?.["mygate/openai/seed-1"]).toEqual({
      input: 3,
      output: 9,
      source: "modelsDev",
    });
    expect(v1.pricing?.["gateway/openai/seed-1"]).toMatchObject({ input: 4, output: 20 });
    expect(v1.pricing?.["mygate/openai/seed-1"]).toMatchObject({ input: 3, output: 9 });
    expect(v1.pricing?.["openrouter/openai/seed-1"]).toMatchObject({ input: 2, output: 10 });
    // Standalone v2 rates keep v1's resolvable prices without per-gateway copies.
    expect(v2.providerPricing?.["fixture-native/extra"]).toEqual({
      ...v1.pricing?.["fixture-native/extra"],
      source: "openCode",
    });
    expect(v2.upstreamPricing).not.toHaveProperty("vendorx/model-a");
    // Gateways pass through the vendor's models.dev slug, not its OpenClaw provider ID.
    expect(v2.upstreamPricing?.["moonshotai/kimi-k3"]).toEqual({
      input: 3,
      output: 15,
      source: "modelsDev",
    });
    expect(
      Object.keys({ ...v2.upstreamPricing, ...v2.providerPricing }).some((key) =>
        key.startsWith("mygate-md/"),
      ),
    ).toBe(false);
    expect(
      Object.keys({ ...v2.upstreamPricing, ...v2.providerPricing }).some((key) =>
        key.startsWith("gateway/"),
      ),
    ).toBe(false);
    expect(
      fetchImpl.mock.calls.filter(([url]) => url === "https://models.opencode.ai/api.json"),
    ).toHaveLength(1);
    await runPublishModelCatalog({
      rootDir,
      fetchImpl: fixtureFetch(),
      now: () => 42,
      sourceCommit: "fixture",
      args: ["--pricing", "--out", "v1-only.json"],
    });
    expect(fs.readFileSync(path.join(rootDir, "v1-only.json"), "utf8")).toBe(
      fs.readFileSync(path.join(rootDir, "v1/catalog.json"), "utf8"),
    );
  });

  it("keeps both prior files on source failure and never writes in dry-run mode", async () => {
    const rootDir = fixtureRoot();
    const out = path.join(rootDir, "v1.json");
    const outV2 = path.join(rootDir, "v2.json");
    fs.writeFileSync(out, "previous v1");
    fs.writeFileSync(outV2, "previous v2");
    const args = ["--pricing", "--out", out, "--out-v2", outV2];
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      runPublishModelCatalog({
        rootDir,
        sourceCommit: "fixture",
        args,
        fetchImpl: async () => {
          throw new Error("fixture outage");
        },
      }),
    ).rejects.toThrow("fixture outage");
    await runPublishModelCatalog({
      rootDir,
      sourceCommit: "fixture",
      args: [...args, "--dry-run"],
      fetchImpl: fixtureFetch(),
    });
    expect(fs.readFileSync(out, "utf8")).toBe("previous v1");
    expect(fs.readFileSync(outV2, "utf8")).toBe("previous v2");
    await expect(
      runPublishModelCatalog({ rootDir, args: ["--out", "same.json", "--out-v2", "./same.json"] }),
    ).rejects.toThrow("different files");
  });

  it.each([
    { problem: "vendor prefix", list: ["anthropic/claude-opus-5"], error: "not a canonical" },
    { problem: "duplicate", list: ["seed-2", "seed-2"], error: "duplicate model id seed-2" },
    {
      problem: "oversized",
      list: Array.from({ length: 201 }, (_, index) => `seed-${index}`),
      error: "at most 200",
    },
  ])("fails publication on a recommended list with a $problem", async ({ list, error }) => {
    const rootDir = fixtureRoot();
    fs.writeFileSync(
      path.join(rootDir, "scripts", "lib", "recommended-models.json"),
      JSON.stringify(list),
    );
    const out = path.join(rootDir, "v1.json");
    fs.writeFileSync(out, "previous v1");
    await expect(
      runPublishModelCatalog({ rootDir, sourceCommit: "fixture", args: ["--out", out] }),
    ).rejects.toThrow(error);
    expect(fs.readFileSync(out, "utf8")).toBe("previous v1");
  });

  it("projects the global list onto each provider's own ids", () => {
    expect(
      projectRecommendedModels(
        [
          "claude-opus-5.5",
          "gpt-6.1-sol",
          "glm-5.3",
          "mistral-medium-3.5",
          "gpt-6-sol",
          "claude-opus-5",
          "kimi-k3",
        ],
        [
          { id: "claude-opus-5" },
          { id: "claude-opus-5-5-fast" },
          { id: "claude-opus-5-5-20260901" },
          { id: "claude-opus-5-5" },
          { id: "accounts/fireworks/models/glm-5p3" },
          { id: "mistral-medium-2604", name: "Mistral Medium 3.5" },
          { id: "gpt-6-sol" },
        ],
      ),
    ).toEqual([
      "claude-opus-5-5",
      "accounts/fireworks/models/glm-5p3",
      "mistral-medium-2604",
      "gpt-6-sol",
    ]);
  });

  it("projects only served rows", () => {
    expect(
      projectRecommendedModels(
        ["claude-opus-5.5", "claude-opus-5", "gpt-6.1-sol", "kimi-k3"],
        [
          // A retired newer family member does not hide its served predecessor.
          { id: "claude-opus-5-5", status: "deprecated" },
          { id: "claude-opus-5" },
          // A retired shorter alias does not win over a served dated id.
          { id: "gpt-6.1-sol", status: "disabled" },
          { id: "gpt-6.1-sol-20261001" },
          { id: "kimi-k3", replacedBy: "kimi-k3.1" },
        ],
      ),
    ).toEqual(["claude-opus-5", "gpt-6.1-sol-20261001"]);
  });

  it("recommends DeepSeek's canonical Flash id from the curated list", () => {
    const curated = JSON.parse(
      fs.readFileSync(path.join("scripts", "lib", "recommended-models.json"), "utf8"),
    );
    expect(
      projectRecommendedModels(curated, [
        { id: "deepseek-v4-flash", name: "DeepSeek V4.1 Flash (Legacy Alias)" },
        { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
        { id: "deepseek-flash", name: "DeepSeek V4.1 Flash" },
      ]),
    ).toEqual(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"]);
  });
});
