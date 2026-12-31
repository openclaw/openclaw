import { describe, expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  captureOperatorModelPolicySnapshot,
  intersectOperatorModelPolicy,
  prepareOperatorModelPolicy,
  restoreOperatorModelPolicySnapshot,
} from "../agents/operator-model-policy.js";
import { createProviderHttpError, ProviderHttpError } from "../agents/provider-http-errors.js";
import { createCapabilityProviderRuntimeDeps } from "../agents/tools/media-tool-shared.js";
import type { ImageGenerationProvider, ImageGenerationRequest } from "./provider-types.js";
import { generateImage, type GenerateImageParams } from "./runtime.js";

type Geometry = NonNullable<ImageGenerationProvider["capabilities"]["geometry"]>;

function imageConfig(primary: string, fallbacks: string[] = [], timeoutMs?: number) {
  return { agents: { defaults: { mediaModels: { image: { primary, fallbacks, timeoutMs } } } } };
}

const imageResult = {
  images: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "sample.png" }],
  model: "img-v1",
};

const referenceImage = { buffer: Buffer.from("reference"), mimeType: "image/png" };
function geometryCapabilities(
  geometry: Geometry | undefined,
  mode: Omit<ImageGenerationProvider["capabilities"]["edit"], "enabled">,
): ImageGenerationProvider["capabilities"] {
  return { generate: mode, edit: { enabled: true, ...mode }, geometry };
}

type ProviderFixture = Pick<ImageGenerationProvider, "id"> & Partial<ImageGenerationProvider>;

function imageRuntime(...fixtures: ProviderFixture[]) {
  const requests: ImageGenerationRequest[] = [];
  const providers: ImageGenerationProvider[] = [];
  for (const fixture of fixtures) {
    providers.push({
      capabilities: { generate: {}, edit: { enabled: false } },
      ...fixture,
      async generateImage(request) {
        requests.push(request);
        return fixture.generateImage ? fixture.generateImage(request) : imageResult;
      },
    });
  }
  return {
    requests,
    run: (
      params: Partial<GenerateImageParams>,
      operatorAuthority?: ReturnType<typeof createTestOperatorAuthority>,
    ) =>
      generateImage(
        { cfg: {}, prompt: "draw a cat", ...params },
        {
          operatorAuthority,
          getProvider: (id) => providers.find((provider) => provider.id === id),
          listProviders: () => providers,
          log: { warn() {} },
        },
      ),
  };
}

describe("image-generation runtime", () => {
  it.each([false, true])(
    "checks the resolved model before dispatch (fallback=%s)",
    async (fallback) => {
      const { run, requests } = imageRuntime({
        id: "sample",
        resolveModelAlias: (model) => (model === "preview" ? "stable" : model),
      });
      const authority = (allowed: string) =>
        createTestOperatorAuthority({
          profileId: "guest",
          scopes: ["operator.write"],
          modelPolicy: prepareOperatorModelPolicy({
            cfg: {},
            policy: { sourceAgent: "main", allow: [`sample/${allowed}`] },
            manifestPlugins: [],
          }),
        });
      const params = fallback
        ? { cfg: imageConfig("sample/other", ["sample/preview"]) }
        : { modelOverride: "sample/preview" };
      await expect(run(params, authority("preview"))).rejects.toThrow(
        "Your operator role cannot use this model.",
      );
      expect(requests).toHaveLength(0);
      await run(params, authority("stable"));
      expect(requests.map((request) => request.model)).toEqual(["stable"]);
    },
  );

  it.each(["preview", "stable"])("honors a saved preview denial for %s", async (model) => {
    const { run, requests } = imageRuntime({
      id: "sample",
      models: ["preview", "stable"],
      resolveModelAlias: (id) => (id === "preview" ? "stable" : id),
    });
    const snapshot = captureOperatorModelPolicySnapshot(
      prepareOperatorModelPolicy({
        cfg: {},
        policy: { sourceAgent: "main", allow: ["sample/*"], deny: ["sample/preview"] },
        manifestPlugins: [],
      }),
    );
    if (!snapshot) {
      throw new Error("expected a saved operator policy");
    }
    const authority = createTestOperatorAuthority({
      profileId: "guest",
      scopes: ["operator.write"],
      modelPolicy: restoreOperatorModelPolicySnapshot(snapshot),
    });
    await expect(run({ cfg: imageConfig(`sample/${model}`) }, authority)).rejects.toThrow(
      "Your operator role cannot use this model.",
    );
    expect(requests).toHaveLength(0);
    await run({ cfg: imageConfig(`sample/${model}`, ["sample/other"]) }, authority);
    expect(requests.map((request) => request.model)).toEqual(["other"]);
  });

  it.each(["neither", "saved", "current"])(
    "checks combined role policies (preview denied by %s)",
    async (denial) => {
      const { run, requests } = imageRuntime({
        id: "sample",
        models: ["preview", "stable"],
        resolveModelAlias: (id) => (id === "preview" ? "stable" : id),
      });
      const role = (which: "saved" | "current") =>
        prepareOperatorModelPolicy({
          cfg: {},
          manifestPlugins: [],
          policy: {
            allow: which === "saved" ? ["sample/stable"] : ["sample/stable", "sample/other"],
            deny: denial === which ? ["sample/preview"] : [],
          },
        });
      const snapshot = captureOperatorModelPolicySnapshot(role("saved"));
      if (!snapshot) {
        throw new Error("expected a saved operator policy");
      }
      const authority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        modelPolicy: intersectOperatorModelPolicy(
          restoreOperatorModelPolicySnapshot(snapshot),
          role("current"),
        ),
      });
      const result = run({ cfg: imageConfig("sample/stable") }, authority);
      if (denial === "neither") {
        await result;
        expect(requests.map((request) => request.model)).toEqual(["stable"]);
      } else {
        await expect(result).rejects.toThrow("Your operator role cannot use this model.");
        expect(requests).toHaveLength(0);
      }
    },
  );

  it.each([
    { source: "fresh", deny: "sample/preview", selection: "Sample/preview" },
    { source: "saved", deny: "sample/preview", selection: "Sample/stable" },
    { source: "current", deny: "sample/preview", selection: "legacy/preview" },
    { source: "saved", deny: "legacy/preview", selection: "legacy/stable" },
    { source: "fresh", deny: "sample/stable", selection: "legacy/preview" },
    { source: "neither", deny: "", selection: "Sample/preview" },
    { source: "neither", deny: "", selection: "legacy/preview" },
  ])(
    "uses Gateway dispatch identity for $selection (denial: $source $deny)",
    async ({ source, deny, selection }) => {
      const requests: string[] = [];
      const provider: ImageGenerationProvider = {
        id: "sample",
        aliases: ["legacy"],
        models: ["preview", "stable", "other"],
        resolveModelAlias: (model) => (model === "preview" ? "stable" : model),
        capabilities: { generate: {}, edit: { enabled: false } },
        async generateImage(request) {
          requests.push(`${request.provider}/${request.model}`);
          return { ...imageResult, model: request.model };
        },
      };
      const role = (saved: boolean) =>
        prepareOperatorModelPolicy({
          cfg: {},
          manifestPlugins: [],
          policy: {
            allow: saved ? ["sample/*", "legacy/*"] : ["sample/*", "legacy/*", "other/model"],
            deny: source === (saved ? "saved" : "current") || source === "fresh" ? [deny] : [],
          },
        });
      const snapshot = captureOperatorModelPolicySnapshot(role(true));
      if (!snapshot) {
        throw new Error("expected saved model policy");
      }
      const current = role(false);
      const authority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        modelPolicy:
          source === "fresh"
            ? current
            : intersectOperatorModelPolicy(restoreOperatorModelPolicySnapshot(snapshot), current),
      });
      const deps = createCapabilityProviderRuntimeDeps([provider], authority);
      const cfg = imageConfig(selection, ["sample/other"]);
      const stored = JSON.stringify(cfg);
      const result = await generateImage(
        { cfg, prompt: "fixture", autoProviderFallback: false },
        deps,
      );
      const expected = deny ? "other" : "stable";
      expect(requests).toEqual([`sample/${expected}`]);
      expect(result).toMatchObject({ provider: "sample", model: expected });
      expect(JSON.stringify(cfg)).toBe(stored);
      requests.length = 0;
      const explicit = generateImage({ cfg, prompt: "fixture", modelOverride: selection }, deps);
      if (deny) {
        await expect(explicit).rejects.toThrow("Your operator role cannot use this model.");
        expect(requests).toHaveLength(0);
      } else {
        await expect(explicit).resolves.toMatchObject({ provider: "sample", model: "stable" });
        expect(requests).toEqual(["sample/stable"]);
      }
    },
  );

  it("deduplicates registered provider and model aliases before dispatch", async () => {
    const requests: string[] = [];
    const provider: ImageGenerationProvider = {
      id: "sample",
      aliases: ["legacy"],
      models: ["preview", "stable"],
      resolveModelAlias: (model) => (model === "preview" ? "stable" : model),
      capabilities: { generate: {}, edit: { enabled: false } },
      async generateImage(request) {
        requests.push(`${request.provider}/${request.model}`);
        throw new Error("fixture unavailable");
      },
    };
    await expect(
      generateImage(
        {
          cfg: imageConfig("legacy/preview", ["Sample/stable", "sample/stable"]),
          prompt: "fixture",
          autoProviderFallback: false,
        },
        createCapabilityProviderRuntimeDeps([provider], undefined),
      ),
    ).rejects.toThrow("fixture unavailable");
    expect(requests).toEqual(["sample/stable"]);
  });

  it.each([true, false])(
    "only substitutes an allowed legacy default for an implicit selection (implicit=%s)",
    async (implicitModel) => {
      const { run, requests } = imageRuntime({
        id: "sample",
        defaultModel: "stable",
        resolveLegacyDefault: () => "preview",
      });
      const authority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg: {},
          policy: { sourceAgent: "main", allow: ["sample/preview"] },
          manifestPlugins: [],
        }),
      });
      const result = run({ cfg: imageConfig("sample/stable"), implicitModel }, authority);
      if (implicitModel) {
        await result;
        expect(requests.map((request) => request.model)).toEqual(["preview"]);
      } else {
        await expect(result).rejects.toThrow("Your operator role cannot use this model.");
        expect(requests).toHaveLength(0);
      }
    },
  );

  it.each([true, false])(
    "checks automatic fallback admission after a configured primary (preview allowed=%s)",
    async (allowPreview) => {
      const { run, requests } = imageRuntime({
        id: "sample",
        defaultModel: "stable",
        isConfiguredAsync: async () => true,
        resolveLegacyDefault: () => "preview",
        async generateImage(request) {
          if (request.model === "stable") {
            throw new ProviderHttpError("missing stable", { status: 404, code: "model_not_found" });
          }
          return { ...imageResult, model: request.model };
        },
      });
      const authority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg: {},
          manifestPlugins: [],
          policy: { allow: allowPreview ? ["sample/preview"] : ["sample/stable"] },
        }),
      });
      const result = run({ cfg: imageConfig("missing/image") }, authority);
      if (allowPreview) {
        await expect(result).resolves.toMatchObject({ model: "preview" });
        expect(requests.map((entry) => entry.model)).toEqual(["preview"]);
      } else {
        await expect(result).rejects.toThrow("missing stable");
        expect(requests.map((entry) => entry.model)).toEqual(["stable"]);
      }
    },
  );

  it.each(["code", "detail"])(
    "checks the admitted policy before trying a legacy default (%s)",
    async (shape) => {
      const { run, requests } = imageRuntime({
        id: "sample",
        defaultModel: "stable",
        resolveLegacyDefault: () => "preview",
        async generateImage() {
          if (shape === "detail") {
            throw await createProviderHttpError(
              Response.json(
                { proxy: "x".repeat(800), detail: "The model 'stable' does not exist." },
                { status: 404 },
              ),
              "model missing",
            );
          }
          throw new ProviderHttpError("model missing", { status: 404, code: "model_not_found" });
        },
      });
      const authority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg: {},
          policy: { sourceAgent: "main", deny: ["sample/preview"] },
          manifestPlugins: [],
        }),
      });
      await expect(
        run({ cfg: imageConfig("sample/stable"), implicitModel: true }, authority),
      ).rejects.toThrow("model missing");
      expect(requests.map((request) => request.model)).toEqual(["stable"]);
    },
  );

  it.each(["grok-imagine-image-unknown", "xai/"])(
    "rejects unknown explicit model %s",
    async (modelOverride) => {
      const { run, requests } = imageRuntime({
        id: "xai",
        defaultModel: "grok-imagine-image",
        models: ["grok-imagine-image"],
      });

      await expect(
        run({
          cfg: imageConfig("xai/grok-imagine-image"),
          modelOverride,
        }),
      ).rejects.toThrow(`Unknown model override: ${modelOverride}`);
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    [180_000, undefined, 180_000],
    [undefined, 600_000, 600_000],
  ])(
    "resolves configured %s or provider %s timeout",
    async (configured, providerDefault, expected) => {
      const { run, requests } = imageRuntime({
        id: "image-plugin",
        defaultTimeoutMs: providerDefault,
      });
      await run({ cfg: imageConfig("image-plugin/img-v1", [], configured) });
      expect(requests[0]).toMatchObject({ timeoutMs: expected });
    },
  );

  it("falls through when an image provider returns an empty buffer", async () => {
    const buffered = (id: string, buffers: Buffer[]) => ({
      id,
      generateImage: async () => ({
        images: buffers.map((buffer) => ({ buffer, mimeType: "image/png" })),
      }),
    });
    const { run } = imageRuntime(
      buffered("empty", [Buffer.from("partial"), Buffer.alloc(0)]),
      buffered("valid", [Buffer.from("png-bytes")]),
    );

    const result = await run({ cfg: imageConfig("empty/img-v1", ["valid/img-v2"]) });

    expect(result.provider).toBe("valid");
    expect(result.images[0]?.buffer).toEqual(Buffer.from("png-bytes"));
    expect(result.attempts).toEqual([
      {
        provider: "empty",
        model: "img-v1",
        error: "Image generation provider returned an empty image buffer at index 1.",
      },
    ]);
  });

  it("keeps an explicit ratio distinct from a discarded size on fallback", async () => {
    const { run, requests } = imageRuntime(
      {
        id: "canvas",
        capabilitiesByModel: {
          precise: {
            ...geometryCapabilities(undefined, { supportsSize: true, supportsAspectRatio: true }),
            output: { formats: ["webp"] },
          },
        },
        async generateImage() {
          throw new Error("incompatible geometry");
        },
      },
      {
        id: "ratio",
        capabilities: geometryCapabilities(
          { aspectRatios: ["16:9", "9:16"] },
          { supportsSize: false, supportsAspectRatio: true },
        ),
      },
    );
    const hints = { size: "1280x720", aspectRatio: "9:16", outputFormat: "webp" } as const;
    const result = await run({
      cfg: imageConfig("canvas/precise", ["ratio/image"]),
      autoProviderFallback: false,
      ...hints,
    });
    expect(requests[0]).toMatchObject(hints);
    expect(requests[1]).toMatchObject({
      provider: "ratio",
      size: undefined,
      aspectRatio: "9:16",
      outputFormat: undefined,
    });
    expect(result.normalization?.aspectRatio?.derivedFrom).toBeUndefined();
    expect(result.metadata).not.toHaveProperty("aspectRatioDerivedFromSize");
    expect(result.ignoredOverrides).toEqual([
      { key: "size", value: "1280x720" },
      { key: "outputFormat", value: "webp" },
    ]);
  });

  it.each([
    ["google", "fal", "fal", ["2K", undefined]],
    ["fal", "google", "google", [undefined, "2K"]],
    ["openai", "google", "google", [undefined, "2K"]],
    ["openai", undefined, "openai", [undefined]],
  ] as const)(
    "applies inferred resolution only to compatible candidates (primary %s, fallback %s)",
    async (primary, fallback, winner, expected) => {
      function resolutionProvider(id: string, geometry?: Geometry) {
        return {
          id,
          capabilities: geometryCapabilities(geometry, { supportsResolution: Boolean(geometry) }),
          async generateImage() {
            if (fallback && primary === id) {
              throw new Error(`${id} unavailable`);
            }
            return { images: imageResult.images };
          },
        };
      }
      const geometry: Geometry = { resolutions: ["1K", "2K", "4K"] };
      const { run, requests } = imageRuntime(
        resolutionProvider("openai"),
        resolutionProvider("google", geometry),
        resolutionProvider("fal", { ...geometry, resolutionsByModel: { image: [] } }),
      );
      const result = await run({
        cfg: imageConfig(`${primary}/image`, fallback ? [`${fallback}/image`] : []),
        inferredResolution: "2K",
        inputImages: [referenceImage],
      });
      expect(result.provider).toBe(winner);
      expect(requests.map((request) => request.resolution)).toEqual(expected);
      if (!fallback) {
        expect(result.ignoredOverrides).toEqual([]);
      }
    },
  );

  it("skips candidates whose model-specific reference limit is too low", async () => {
    const { run, requests } = imageRuntime({
      id: "fal",
      capabilities: {
        generate: {},
        edit: {
          enabled: true,
          maxInputImages: 1,
          maxInputImagesByModel: {
            "xai/grok-imagine-image": 3,
            "google/nano-banana-2-lite": 14,
          },
        },
      },
      generateImage: async () => ({ images: imageResult.images }),
    });
    const result = await run({
      cfg: imageConfig("fal/xai/grok-imagine-image", ["fal/google/nano-banana-2-lite"]),
      prompt: "combine references",
      inputImages: Array.from({ length: 14 }, () => referenceImage),
    });
    expect(result.model).toBe("google/nano-banana-2-lite");
    expect(requests.map((request) => request.model)).toEqual(["google/nano-banana-2-lite"]);
    expect(result.attempts).toEqual([
      {
        provider: "fal",
        model: "xai/grok-imagine-image",
        error: "fal/xai/grok-imagine-image supports at most 3 reference images, 14 requested",
      },
    ]);
  });

  it.each([
    ["family/pro/edit", 12],
    ["family/pro/v2", 10],
    ["family/basic", 5],
    ["other", 1],
  ] as const)("enforces the reference limit for %s", async (model, limit) => {
    const { run, requests } = imageRuntime({
      id: "test",
      capabilities: {
        generate: {},
        edit: {
          enabled: true,
          maxInputImages: 1,
          maxInputImagesByModel: { "family/pro/edit": 12 },
          maxInputImagesByModelPrefix: { family: 5, "family/pro": 10 },
        },
      },
    });
    const modelOverride = `test/${model}`;
    const result = await run({
      modelOverride,
      inputImages: Array.from({ length: limit }, () => referenceImage),
    });
    expect(result.images).toEqual(imageResult.images);
    expect(requests[0]?.model).toBe(model);

    await expect(
      run({
        modelOverride,
        inputImages: Array.from({ length: limit + 1 }, () => referenceImage),
      }),
    ).rejects.toThrow(
      `${modelOverride} supports at most ${limit} reference image${limit === 1 ? "" : "s"}, ${limit + 1} requested`,
    );
    expect(requests).toHaveLength(1);
  });

  it("preserves flexible-model dimensions for reference-image edits", async () => {
    const { run, requests } = imageRuntime({
      id: "canvas",
      capabilities: geometryCapabilities(
        {
          sizes: ["1024x1024", "2048x1152", "1152x2048", "1536x1024"],
          sizesByModel: { "flexible-image": [] },
        },
        { supportsSize: true, supportsAspectRatio: false },
      ),
    });

    const result = await run({
      cfg: imageConfig("canvas/flexible-image"),
      aspectRatio: "9:16",
      inputImages: [referenceImage],
    });

    expect(requests[0]).toMatchObject({ aspectRatio: undefined, size: "1152x2048" });
    expect(result.ignoredOverrides).toStrictEqual([]);
    expect(result.normalization?.size).toEqual({
      applied: "1152x2048",
      derivedFrom: "aspectRatio",
    });
  });

  it("compares returned dimensions against the preset sent by the provider", async () => {
    const buffer = createSolidPngBuffer(3, 2, { r: 255, g: 0, b: 0 });
    const { run } = imageRuntime({
      id: "canvas",
      capabilities: geometryCapabilities(undefined, { supportsSize: true }),
      generateImage: async () => ({
        images: [{ buffer, mimeType: "image/png" }],
        metadata: { requestedSize: "6x4", normalizedSize: "3x2" },
      }),
    });
    const result = await run({ modelOverride: "canvas/image", size: "6x4" });
    expect(result.ignoredOverrides).toEqual([]);
    expect(result.normalization?.size).toEqual({ requested: "6x4", applied: "3x2" });
  });

  it("uses model-specific geometry lists before provider normalization", async () => {
    const model = "krea/v2/medium/text-to-image";
    const { run, requests } = imageRuntime({
      id: "fal",
      capabilities: geometryCapabilities(
        {
          sizes: ["1024x1024", "1536x1024", "1024x1536"],
          sizesByModel: { [model]: [] },
          aspectRatios: ["1:1", "4:3", "3:2", "16:9"],
          aspectRatiosByModel: { [model]: ["1:1", "2:1", "20:9"] },
          resolutions: ["1K", "2K", "4K"],
          resolutionsByModel: { [model]: ["1K", "2K"] },
        },
        { supportsSize: true, supportsAspectRatio: true, supportsResolution: true },
      ),
    });

    await run({
      cfg: imageConfig(`fal/${model}`),
      size: "1024x768",
      aspectRatio: "20:9",
      resolution: "4K",
    });

    expect(requests[0]).toMatchObject({
      size: "1024x768",
      aspectRatio: "20:9",
      resolution: "2K",
    });
  });

  it("ignores an explicit resolution for a model with no resolutions", async () => {
    const { run, requests } = imageRuntime({
      id: "minimax",
      capabilities: geometryCapabilities(
        { resolutions: [], resolutionsByModel: { "image-hd": ["1K", "4K"] } },
        { supportsResolution: true },
      ),
    });

    const result = await run({
      cfg: imageConfig("minimax/image-01"),
      resolution: "4K",
    });

    expect(requests[0]).toMatchObject({ resolution: undefined });
    expect(result.ignoredOverrides).toEqual([{ key: "resolution", value: "4K" }]);
  });

  const legacyOutput: ImageGenerationProvider["capabilities"]["output"] = {
    qualities: ["low"],
    formats: ["png"],
    backgrounds: ["opaque"],
    qualitiesByModel: { extended: ["max"] },
    formatsByModel: { extended: ["webp"] },
    backgroundsByModel: { extended: ["transparent"] },
  };
  it.each([undefined, "webp"] as const)(
    "reapplies %s output format for the fallback model",
    async (outputFormat) => {
      const { run, requests } = imageRuntime({
        id: "image-plugin",
        capabilities: { generate: {}, edit: { enabled: false }, output: legacyOutput },
        async generateImage(req) {
          if (req.model === "legacy") {
            throw new Error("primary unavailable");
          }
          return { images: imageResult.images };
        },
      });
      const result = await run({
        cfg: imageConfig("image-plugin/legacy", ["image-plugin/extended"]),
        autoProviderFallback: false,
        outputFormat,
      });
      expect(result.model).toBe("extended");
      expect(requests.map((req) => [req.model, req.outputFormat])).toEqual([
        ["legacy", undefined],
        ["extended", outputFormat],
      ]);
      expect(result.ignoredOverrides).toEqual([]);
    },
  );

  it.each([
    ["missing", undefined, "low", "jpeg", false],
    ["legacy", legacyOutput, "max", "webp", true],
  ] as const)(
    "filters output hints against %s capabilities",
    async (_kind, output, quality, outputFormat, edit) => {
      const { run, requests } = imageRuntime({
        id: "test",
        capabilities: { generate: {}, edit: { enabled: edit }, output },
      });
      const hints = { quality, outputFormat, background: "transparent" } as const;
      const result = await run({ modelOverride: "test/legacy", ...hints });
      expect(requests[0]).toMatchObject({
        quality: undefined,
        outputFormat: undefined,
        background: undefined,
      });
      expect(result.ignoredOverrides).toEqual(
        Object.entries(hints).map(([key, value]) => ({ key, value })),
      );
    },
  );
});
