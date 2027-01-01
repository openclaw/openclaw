import { beforeEach, expect, it, vi } from "vitest";
import type { AgentToolModelConfig } from "../config/types.agents-shared.js";
import type { MusicGenerationProvider, MusicGenerationRequest } from "./provider-types.js";
import type { GenerateMusicParams } from "./runtime-types.js";
import { generateMusic } from "./runtime.js";

let providers: MusicGenerationProvider[] = [];
const listProviders = vi.fn(() => providers);
const runtimeDeps: NonNullable<Parameters<typeof generateMusic>[1]> = {
  getProvider: (id) => providers.find((provider) => provider.id === id),
  listProviders,
};
function runGenerateMusic(
  params: Partial<GenerateMusicParams> = {},
  model: AgentToolModelConfig = { primary: "music/track-v1" },
) {
  return generateMusic(
    {
      cfg: { agents: { defaults: { mediaModels: { music: model } } } },
      prompt: "play a synth line",
      ...params,
    },
    runtimeDeps,
  );
}
function createProvider(id = "music", capabilities: MusicGenerationProvider["capabilities"] = {}) {
  return {
    id,
    capabilities,
    generateMusic: vi.fn(async (req: MusicGenerationRequest) => ({
      tracks: [{ buffer: Buffer.from("mp3-bytes"), mimeType: "audio/mpeg" }],
      model: req.model,
    })),
  };
}
function expectRequest(request: Partial<MusicGenerationRequest>) {
  expect(providers[0]!.generateMusic).toHaveBeenCalledWith(expect.objectContaining(request));
}
beforeEach(() => {
  providers = [createProvider()];
  listProviders.mockClear();
});

it.each([undefined, "wav"] as const)(
  "reapplies %s format for the fallback model",
  async (format) => {
    const provider = createProvider("music", {
      generate: {
        supportsFormat: true,
        supportedFormatsByModel: { first: ["mp3"], second: ["wav"] },
      },
    });
    providers = [provider];
    provider.generateMusic.mockRejectedValueOnce(new Error("primary unavailable"));
    const result = await runGenerateMusic(
      { autoProviderFallback: false, format },
      { primary: "music/first", fallbacks: ["music/second"] },
    );
    expect(result.model).toBe("second");
    expect(provider.generateMusic.mock.calls.map(([req]) => [req.model, req.format])).toEqual([
      ["first", undefined],
      ["second", format],
    ]);
    expect(result.ignoredOverrides).toEqual([]);
  },
);

it("inherits the configured timeout", async () => {
  await runGenerateMusic({}, { primary: "music/track-v1", timeoutMs: 300_000 });
  expectRequest({ timeoutMs: 300_000 });
});

it("skips provider discovery when fallback is disabled", async () => {
  expect((await runGenerateMusic({ autoProviderFallback: false })).provider).toBe("music");
  expect(listProviders).not.toHaveBeenCalled();
});

it("rejects empty audio", async () => {
  providers[0]!.generateMusic = async () => ({
    tracks: [{ buffer: Buffer.alloc(0), mimeType: "audio/mpeg" }],
  });
  await expect(runGenerateMusic()).rejects.toThrow(
    "Music generation provider returned an empty track buffer at index 0.",
  );
});

it.each(["generate", "edit", "model-specific"] as const)(
  "normalizes optional overrides for %s capabilities",
  async (mode) => {
    const modelSpecific = mode === "model-specific";
    const model = modelSpecific ? "nested/model" : "track-v1";
    const lyrics = { lyrics: "rise up", instrumental: true };
    const acceptsLyrics = { supportsLyrics: true, supportsInstrumental: true };
    providers[0]!.capabilities = {
      generate: {
        ...acceptsLyrics,
        supportsFormat: true,
        supportedFormatsByModel: { "track-v1": ["mp3"] },
        ...(modelSpecific && {
          supportsLyricsByModel: { [model]: false },
          supportsInstrumentalByModel: { [model]: false },
        }),
      },
      edit: { enabled: true, maxInputImages: 1, ...acceptsLyrics },
    };
    const ignored = modelSpecific
      ? lyrics
      : { durationSeconds: 30, format: mode === "edit" ? "mp3" : "wav" };
    const result = await runGenerateMusic(
      {
        ...lyrics,
        ...(modelSpecific ? {} : { durationSeconds: 30, format: mode === "edit" ? "mp3" : "wav" }),
        ...(mode === "edit" && { inputImages: [{ url: "https://example.test/a.png" }] }),
      },
      { primary: `music/${model}` },
    );
    expectRequest({
      ...(modelSpecific ? {} : lyrics),
      ...Object.fromEntries(Object.keys(ignored).map((key) => [key, undefined])),
    });
    expect(result.ignoredOverrides).toEqual(
      Object.entries(ignored).map(([key, value]) => ({ key, value })),
    );
  },
);

it("clamps duration and records normalization metadata", async () => {
  providers[0]!.capabilities = { generate: { supportsDuration: true, maxDurationSeconds: 30 } };
  const result = await runGenerateMusic({ durationSeconds: 45 });
  expectRequest({ durationSeconds: 30 });
  expect(result.ignoredOverrides).toStrictEqual([]);
  expect(result.normalization?.durationSeconds).toEqual({ requested: 45, applied: 30 });
  expect(result).toMatchObject({
    metadata: { requestedDurationSeconds: 45, normalizedDurationSeconds: 30 },
  });
});

it.each([
  { model: "automatic", durationSeconds: 42, rejected: true },
  { model: "bounded", durationSeconds: 191, rejected: true },
  { model: "bounded", durationSeconds: 1.5, rejected: true },
  { model: "bounded", durationSeconds: 190, rejected: false },
  { model: "fractional", durationSeconds: 30.5, rejected: false },
])("enforces exact $model durations before normalization ($durationSeconds)", async (testCase) => {
  providers[0]!.capabilities = {
    generate: {
      supportsDuration: true,
      maxDurationSeconds: 240,
      durationConstraintsByModel: {
        automatic: false,
        bounded: { minSeconds: 1, maxSeconds: 190, integer: true },
        fractional: { minSeconds: 5, maxSeconds: 240 },
      },
    },
  };
  const result = runGenerateMusic(
    { durationSeconds: testCase.durationSeconds, autoProviderFallback: false },
    { primary: `music/${testCase.model}` },
  );
  if (testCase.rejected) {
    await expect(result).rejects.toThrow("durationSeconds");
    expect(providers[0]!.generateMusic).not.toHaveBeenCalled();
  } else {
    expect((await result).normalization).toBeUndefined();
    expectRequest({ durationSeconds: testCase.durationSeconds });
  }
});

it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
  "ignores inherited lyrics and instrumental overrides for %s",
  async (model) => {
    providers[0]!.capabilities = {
      generate: {
        supportsLyrics: false,
        supportsInstrumental: false,
        supportsLyricsByModel: { own: true },
        supportsInstrumentalByModel: { own: true },
      },
    };
    const result = await runGenerateMusic(
      { lyrics: "rise up", instrumental: true, autoProviderFallback: false },
      { primary: `music/${model}` },
    );
    expectRequest({ lyrics: undefined, instrumental: undefined });
    expect(result.ignoredOverrides).toEqual([
      { key: "lyrics", value: "rise up" },
      { key: "instrumental", value: true },
    ]);
  },
);

it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
  "ignores inherited duration constraints for %s",
  async (model) => {
    providers[0]!.capabilities = {
      generate: {
        supportsDuration: true,
        maxDurationSeconds: 30,
        durationConstraintsByModel: { own: { minSeconds: 5, maxSeconds: 10 } },
      },
    };
    const result = await runGenerateMusic(
      { durationSeconds: 45, autoProviderFallback: false },
      { primary: `music/${model}` },
    );
    expectRequest({ durationSeconds: 30 });
    expect(result.normalization?.durationSeconds).toEqual({ requested: 45, applied: 30 });
  },
);

it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
  "ignores inherited format overrides for %s",
  async (model) => {
    providers[0]!.capabilities = {
      generate: {
        supportsFormat: true,
        supportedFormats: ["mp3"],
        supportedFormatsByModel: { own: ["wav"] },
      },
    };
    const result = await runGenerateMusic(
      { format: "wav", autoProviderFallback: false },
      { primary: `music/${model}` },
    );
    expectRequest({ format: undefined });
    expect(result.ignoredOverrides).toEqual([{ key: "format", value: "wav" }]);
  },
);

it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
  "ignores inherited edit reference limits for %s",
  async (model) => {
    const provider = createProvider("music", {
      edit: { enabled: true, maxInputImages: 1, maxInputImagesByModel: { song: 0 } },
    });
    providers = [provider];
    await expect(
      runGenerateMusic(
        {
          inputImages: [
            { url: "https://example.test/a.png" },
            { url: "https://example.test/b.png" },
          ],
          autoProviderFallback: false,
        },
        { primary: `music/${model}` },
      ),
    ).rejects.toThrow(`music/${model} supports at most 1 reference image, 2 requested`);
    expect(provider.generateMusic).not.toHaveBeenCalled();
  },
);

it("skips a text-only music model when its sibling accepts the supplied cover", async () => {
  const provider = createProvider("music", {
    edit: { enabled: true, maxInputImages: 2, maxInputImagesByModel: { song: 0 } },
  });
  providers = [provider];
  const result = await runGenerateMusic(
    { inputImages: [{ url: "https://example.test/cover.png" }] },
    { primary: "music/song", fallbacks: ["music/clip"] },
  );
  expect(provider.generateMusic).toHaveBeenCalledTimes(1);
  expect(result.model).toBe("clip");
});

it("skips candidates with insufficient reference-image capacity", async () => {
  const incompatible = createProvider("fal", { edit: { enabled: true, maxInputImages: 1 } });
  providers = [
    incompatible,
    createProvider("google", { edit: { enabled: true, maxInputImages: 14 } }),
  ];
  const result = await runGenerateMusic(
    {
      inputImages: [{ url: "https://example.test/a.png" }, { url: "https://example.test/b.png" }],
    },
    { primary: "fal/prompt-only", fallbacks: ["google/lyria"] },
  );
  expect(incompatible.generateMusic).not.toHaveBeenCalled();
  expect(result.provider).toBe("google");
});
