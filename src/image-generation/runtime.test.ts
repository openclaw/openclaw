import { beforeEach, describe, expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { ImageGenerationProvider, ImageGenerationRequest } from "./provider-types.js";
import { generateImage, type GenerateImageParams } from "./runtime.js";

type ImageGenerationRuntimeDeps = NonNullable<Parameters<typeof generateImage>[1]>;
type Geometry = NonNullable<ImageGenerationProvider["capabilities"]["geometry"]>;

let providers: ImageGenerationProvider[] = [];

const runtimeDeps: ImageGenerationRuntimeDeps = {
  getProvider: (providerId) => providers.find((provider) => provider.id === providerId),
  listProviders: () => providers,
  log: { warn() {} },
};

function imageConfig(primary: string, fallbacks: string[] = [], timeoutMs?: number) {
  return { agents: { defaults: { mediaModels: { image: { primary, fallbacks, timeoutMs } } } } };
}

function runGenerateImage(params: Partial<GenerateImageParams>) {
  return generateImage({ cfg: {}, prompt: "draw a cat", ...params }, runtimeDeps);
}

const imageResult = {
  images: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "sample.png" }],
  model: "img-v1",
};
let seenRequest: ImageGenerationRequest | undefined;

const referenceImage = { buffer: Buffer.from("reference"), mimeType: "image/png" };
function geometryCapabilities(
  geometry: Geometry | undefined,
  mode: Omit<ImageGenerationProvider["capabilities"]["edit"], "enabled">,
): ImageGenerationProvider["capabilities"] {
  return { generate: mode, edit: { enabled: true, ...mode }, geometry };
}

function createProvider(
  id: string,
  overrides: Partial<Omit<ImageGenerationProvider, "id">> = {},
): ImageGenerationProvider {
  return {
    id,
    capabilities: { generate: {}, edit: { enabled: false } },
    async generateImage(req) {
      seenRequest = req;
      return imageResult;
    },
    ...overrides,
  };
}

function createBufferedImageProvider(id: string, buffers: Buffer[]): ImageGenerationProvider {
  return createProvider(id, {
    generateImage: async () => ({
      images: buffers.map((buffer) => ({ buffer, mimeType: "image/png" })),
    }),
  });
}

function useProvider(id: string, overrides?: Partial<Omit<ImageGenerationProvider, "id">>) {
  providers = [createProvider(id, overrides)];
}

describe("image-generation runtime", () => {
  beforeEach(() => {
    providers = [];
    seenRequest = undefined;
  });

  it.each(["grok-imagine-image-unknown", "xai/"])(
    "rejects unknown explicit model %s",
    async (modelOverride) => {
      useProvider("xai", {
        defaultModel: "grok-imagine-image",
        models: ["grok-imagine-image"],
      });

      await expect(
        runGenerateImage({
          cfg: imageConfig("xai/grok-imagine-image"),
          modelOverride,
        }),
      ).rejects.toThrow(`Unknown model override: ${modelOverride}`);
      expect(seenRequest).toBeUndefined();
    },
  );

  it.each([
    [180_000, undefined, 180_000],
    [undefined, 600_000, 600_000],
  ])(
    "resolves configured %s or provider %s timeout",
    async (configured, providerDefault, expected) => {
      useProvider("image-plugin", { defaultTimeoutMs: providerDefault });
      await runGenerateImage({ cfg: imageConfig("image-plugin/img-v1", [], configured) });
      expect(seenRequest).toMatchObject({ timeoutMs: expected });
    },
  );

  it("falls through when an image provider returns an empty buffer", async () => {
    providers = [
      createBufferedImageProvider("empty", [Buffer.from("partial"), Buffer.alloc(0)]),
      createBufferedImageProvider("valid", [Buffer.from("png-bytes")]),
    ];

    const result = await runGenerateImage({ cfg: imageConfig("empty/img-v1", ["valid/img-v2"]) });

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
    let primary: ImageGenerationRequest | undefined;
    providers = [
      createProvider("canvas", {
        capabilitiesByModel: {
          precise: {
            ...geometryCapabilities(undefined, { supportsSize: true, supportsAspectRatio: true }),
            output: { formats: ["webp"] },
          },
        },
        async generateImage(req) {
          primary = req;
          throw new Error("incompatible geometry");
        },
      }),
      createProvider("ratio", {
        capabilities: geometryCapabilities(
          { aspectRatios: ["16:9", "9:16"] },
          { supportsSize: false, supportsAspectRatio: true },
        ),
      }),
    ];
    const hints = { size: "1280x720", aspectRatio: "9:16", outputFormat: "webp" } as const;
    const result = await runGenerateImage({
      cfg: imageConfig("canvas/precise", ["ratio/image"]),
      autoProviderFallback: false,
      ...hints,
    });
    expect(primary).toMatchObject(hints);
    expect(seenRequest).toMatchObject({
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

  it("applies inferred resolution only to compatible fallback candidates", async () => {
    const seenResolutions: Array<string | undefined> = [];
    let unavailableProvider = "";
    function resolutionProvider(
      id: string,
      supportsResolution: boolean,
      resolutionsByModel?: Geometry["resolutionsByModel"],
    ) {
      return createProvider(id, {
        capabilities: geometryCapabilities(
          supportsResolution ? { resolutions: ["1K", "2K", "4K"], resolutionsByModel } : undefined,
          { supportsResolution },
        ),
        async generateImage(req) {
          seenResolutions.push(req.resolution);
          if (unavailableProvider === id) {
            throw new Error(`${id} unavailable`);
          }
          return { images: imageResult.images };
        },
      });
    }
    providers = [
      resolutionProvider("openai", false),
      resolutionProvider("google", true),
      resolutionProvider("fal", true, { image: [] }),
    ];
    for (const [primary, fallback, unavailable, winner, expected] of [
      ["google/image", "fal/image", "google", "fal", ["2K", undefined]],
      ["fal/image", "google/image", "fal", "google", [undefined, "2K"]],
      ["openai/image", "google/image", "openai", "google", [undefined, "2K"]],
      ["openai/image", undefined, "", "openai", [undefined]],
    ] as const) {
      unavailableProvider = unavailable;
      seenResolutions.length = 0;
      const result = await runGenerateImage({
        cfg: imageConfig(primary, fallback ? [fallback] : []),
        inferredResolution: "2K",
        inputImages: [referenceImage],
      });
      expect(result.provider).toBe(winner);
      expect(seenResolutions).toEqual(expected);
      if (!fallback) {
        expect(result.ignoredOverrides).toEqual([]);
      }
    }
  });

  it("skips candidates whose model-specific reference limit is too low", async () => {
    const attemptedModels: string[] = [];
    useProvider("fal", {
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
      async generateImage(req) {
        attemptedModels.push(req.model);
        return { images: imageResult.images };
      },
    });
    const result = await runGenerateImage({
      cfg: imageConfig("fal/xai/grok-imagine-image", ["fal/google/nano-banana-2-lite"]),
      prompt: "combine references",
      inputImages: Array.from({ length: 14 }, () => referenceImage),
    });
    expect(result.model).toBe("google/nano-banana-2-lite");
    expect(attemptedModels).toEqual(["google/nano-banana-2-lite"]);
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
    useProvider("test", {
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
    const result = await runGenerateImage({
      modelOverride,
      inputImages: Array.from({ length: limit }, () => referenceImage),
    });
    expect(result.images).toEqual(imageResult.images);
    expect(seenRequest?.model).toBe(model);

    seenRequest = undefined;
    await expect(
      runGenerateImage({
        modelOverride,
        inputImages: Array.from({ length: limit + 1 }, () => referenceImage),
      }),
    ).rejects.toThrow(
      `${modelOverride} supports at most ${limit} reference image${limit === 1 ? "" : "s"}, ${limit + 1} requested`,
    );
    expect(seenRequest).toBeUndefined();
  });

  it("preserves flexible-model dimensions for reference-image edits", async () => {
    useProvider("canvas", {
      capabilities: geometryCapabilities(
        {
          sizes: ["1024x1024", "2048x1152", "1152x2048", "1536x1024"],
          sizesByModel: { "flexible-image": [] },
        },
        { supportsSize: true, supportsAspectRatio: false },
      ),
    });

    const result = await runGenerateImage({
      cfg: imageConfig("canvas/flexible-image"),
      aspectRatio: "9:16",
      inputImages: [referenceImage],
    });

    expect(seenRequest).toMatchObject({ aspectRatio: undefined, size: "1152x2048" });
    expect(result.ignoredOverrides).toStrictEqual([]);
    expect(result.normalization?.size).toEqual({
      applied: "1152x2048",
      derivedFrom: "aspectRatio",
    });
  });

  it("compares returned dimensions against the preset sent by the provider", async () => {
    const buffer = createSolidPngBuffer(3, 2, { r: 255, g: 0, b: 0 });
    useProvider("canvas", {
      capabilities: geometryCapabilities(undefined, { supportsSize: true }),
      generateImage: async () => ({
        images: [{ buffer, mimeType: "image/png" }],
        metadata: { requestedSize: "6x4", normalizedSize: "3x2" },
      }),
    });
    const result = await runGenerateImage({ modelOverride: "canvas/image", size: "6x4" });
    expect(result.ignoredOverrides).toEqual([]);
    expect(result.normalization?.size).toEqual({ requested: "6x4", applied: "3x2" });
  });

  it("uses model-specific geometry lists before provider normalization", async () => {
    const model = "krea/v2/medium/text-to-image";
    useProvider("fal", {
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

    await runGenerateImage({
      cfg: imageConfig(`fal/${model}`),
      size: "1024x768",
      aspectRatio: "20:9",
      resolution: "4K",
    });

    expect(seenRequest).toMatchObject({
      size: "1024x768",
      aspectRatio: "20:9",
      resolution: "2K",
    });
  });

  it("ignores an explicit resolution for a model with no resolutions", async () => {
    useProvider("minimax", {
      capabilities: geometryCapabilities(
        { resolutions: [], resolutionsByModel: { "image-hd": ["1K", "4K"] } },
        { supportsResolution: true },
      ),
    });

    const result = await runGenerateImage({
      cfg: imageConfig("minimax/image-01"),
      resolution: "4K",
    });

    expect(seenRequest?.resolution).toBeUndefined();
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
      const requests: ImageGenerationRequest[] = [];
      useProvider("image-plugin", {
        capabilities: { generate: {}, edit: { enabled: false }, output: legacyOutput },
        async generateImage(req) {
          requests.push(req);
          if (req.model === "legacy") {
            throw new Error("primary unavailable");
          }
          return { images: imageResult.images };
        },
      });
      const result = await runGenerateImage({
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
      useProvider("test", { capabilities: { generate: {}, edit: { enabled: edit }, output } });
      const hints = { quality, outputFormat, background: "transparent" } as const;
      const result = await runGenerateImage({ modelOverride: "test/legacy", ...hints });
      expect(seenRequest).toMatchObject({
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
