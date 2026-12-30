import { expect, it } from "vitest";
import type { AgentToolModelConfig } from "../config/types.agents-shared.js";
import type { OpenClawConfig } from "../config/types.js";
import type { VideoGenerationProvider, VideoGenerationRequest } from "./provider-types.js";
import { generateVideo, type GenerateVideoParams } from "./runtime.js";
import type {
  GeneratedVideoAsset,
  VideoGenerationProviderCapabilities as Capabilities,
} from "./types.js";
type Rejection = [Partial<GenerateVideoParams>, Capabilities, RegExp | string, Capabilities?];

let providers: VideoGenerationProvider[] = [];
const runtimeDeps = {
  getProvider: (providerId) => providers.find((provider) => provider.id === providerId),
  listProviders: () => providers,
  getProviderEnvVars: () => [],
  log: { debug: () => {}, warn: () => {} },
} satisfies NonNullable<Parameters<typeof generateVideo>[1]>;
const inputImages = [1, 2].map((n) => ({ url: `https://example.com/${n}.png` }));
const inputVideos = [{ url: "https://example.com/reference.mp4" }];
const inputAudios = [{ url: "https://example.com/reference.mp3", role: "reference_audio" }];
const inputVideoPair = [...inputVideos, { url: "https://example.com/second.mp4" }];
const inputAudioPair = [
  ...inputAudios,
  { url: "https://example.com/second.mp3", role: "reference_audio" },
];

function runGenerateVideo(params: Partial<GenerateVideoParams> = {}) {
  return generateVideo(
    {
      cfg: videoConfig({ primary: `${providers[0]?.id}/vid-v1` }),
      prompt: "animate a cat",
      ...params,
    },
    runtimeDeps,
  );
}

function videoConfig(video: AgentToolModelConfig): OpenClawConfig {
  return { agents: { defaults: { mediaModels: { video } } } };
}

function videoResult(model?: string) {
  return { videos: [{ buffer: Buffer.from("mp4-bytes"), mimeType: "video/mp4" }], model };
}

function assetProvider(id: string, videos: GeneratedVideoAsset[]): VideoGenerationProvider {
  return {
    id,
    capabilities: {},
    generateVideo: async () => ({ videos }),
  };
}

function expectSkipped(
  result: Awaited<ReturnType<typeof runGenerateVideo>>,
  provider: string,
  error: RegExp,
) {
  expect(result.attempts).toEqual([
    expect.objectContaining({ provider, error: expect.stringMatching(error) }),
  ]);
}

function rejectingProvider(
  id: string,
  overrides: Partial<VideoGenerationProvider> = {},
): VideoGenerationProvider {
  return {
    id,
    capabilities: {},
    async generateVideo() {
      throw new Error("should not be called");
    },
    ...overrides,
  };
}

function useCapturingProvider(
  overrides: Omit<Partial<VideoGenerationProvider>, "generateVideo"> = {},
) {
  const requests: VideoGenerationRequest[] = [];
  const provider: VideoGenerationProvider = {
    id: "video-plugin",
    capabilities: {},
    ...overrides,
    async generateVideo(req) {
      requests.push(req);
      return videoResult(req.model);
    },
  };
  providers = [provider];
  return requests;
}

it("requires a unique saved or requested name even without a configured primary", async () => {
  const requests = useCapturingProvider({ models: ["shared"] });
  providers.push(rejectingProvider("other", { models: ["shared"] }));
  for (const params of [
    { cfg: videoConfig("shared") },
    {
      cfg: videoConfig({ primary: "shared", fallbacks: ["video-plugin/other"] }),
      autoProviderFallback: false,
    },
    {
      cfg: videoConfig({ primary: "video-plugin/other", fallbacks: ["shared"] }),
      autoProviderFallback: false,
    },
    { cfg: videoConfig("shared"), autoProviderFallback: true },
    { cfg: {}, modelOverride: "shared" },
    { cfg: {}, modelOverride: "shared", autoProviderFallback: false },
    { cfg: {}, modelOverride: "shared", autoProviderFallback: true },
  ]) {
    await expect(runGenerateVideo(params)).rejects.toThrow("video-plugin/shared or other/shared");
  }
  expect(requests).toEqual([]);
  await runGenerateVideo({ cfg: videoConfig("video-plugin/shared") });
  expect(requests).toHaveLength(1);
});

it("rejects unlisted saved names before trying a paid fallback", async () => {
  const requests = useCapturingProvider({
    defaultModel: "alt",
    isConfiguredAsync: async () => true,
  });
  for (const video of [
    { primary: "missing", fallbacks: ["video-plugin/alt"] },
    { primary: "video-plugin/alt", fallbacks: ["missing"] },
    { primary: "missing" },
  ]) {
    await expect(
      runGenerateVideo({ cfg: videoConfig(video), autoProviderFallback: true }),
    ).rejects.toThrow("Unknown configured model: missing");
  }
  expect(requests).toEqual([]);
});

it("does not append another credentialed provider to a saved model", async () => {
  const requests = useCapturingProvider({
    defaultModel: "alt",
    isConfiguredAsync: async () => true,
  });
  providers.push(rejectingProvider("other"));
  await expect(runGenerateVideo({ cfg: videoConfig("other/primary") })).rejects.toThrow(
    "should not be called",
  );
  expect(requests).toEqual([]);
});

it("reports an ignored size when the model accepts the requested ratio directly", async () => {
  const requests = useCapturingProvider({
    capabilities: { generate: { supportsAspectRatio: true, aspectRatios: ["16:9", "9:16"] } },
  });
  const result = await runGenerateVideo({ size: "1280x720", aspectRatio: "9:16" });
  expect(requests[0]).toMatchObject({ size: undefined, aspectRatio: "9:16" });
  expect(result.ignoredOverrides).toEqual([{ key: "size", value: "1280x720" }]);
  expect(result.normalization).toBeUndefined();
  expect(result.metadata).toEqual({});
});

it.each([undefined, 7])(
  "resolves %s seconds and duration hints independently on fallback",
  async (durationSeconds) => {
    const hint = Symbol.for("openclaw.videoGeneration.supportedDurations");
    const requests: VideoGenerationRequest[] = [];
    providers = [
      {
        id: "video-plugin",
        capabilities: {
          generate: {
            supportedDurationSecondsByModel: { first: [4, 8] },
          },
        },
        async generateVideo(req) {
          requests.push(req);
          if (req.model === "first") {
            throw new Error("primary unavailable");
          }
          return videoResult(req.model);
        },
      },
    ];

    const result = await runGenerateVideo({
      cfg: videoConfig({
        primary: "video-plugin/first",
        fallbacks: ["video-plugin/second"],
      }),
      durationSeconds,
      autoProviderFallback: false,
    });

    expectSkipped(result, "video-plugin", /primary unavailable/);
    expect(result.model).toBe("second");
    expect(requests.map((req) => req.model)).toEqual(["first", "second"]);
    expect(requests[0]).not.toBe(requests[1]);
    expect(requests.map((req) => req.durationSeconds)).toEqual([
      durationSeconds === undefined ? undefined : 8,
      durationSeconds,
    ]);
    expect(Reflect.get(requests[0]!, hint)).toEqual([4, 8]);
    expect(Object.hasOwn(requests[1]!, hint)).toBe(false);
    expect(result.normalization).toBeUndefined();
  },
);

it("falls through when a video provider returns an empty buffer", async () => {
  providers = [
    assetProvider(
      "empty",
      [Buffer.from("partial"), Buffer.alloc(0)].map((buffer) => ({
        buffer,
        mimeType: "video/mp4",
      })),
    ),
    assetProvider("valid", videoResult().videos),
  ];
  const result = await runGenerateVideo({
    cfg: videoConfig({ primary: "empty/vid-v1", fallbacks: ["valid/vid-v2"] }),
  });
  expect(result.provider).toBe("valid");
  expect(result.videos[0]?.buffer).toEqual(Buffer.from("mp4-bytes"));
  expectSkipped(result, "empty", /empty video buffer at index 1/);
  expect(result.attempts[0]?.model).toBe("vid-v1");
});

it("falls back when a provider returns an unresolvable relative video reference", async () => {
  providers = [
    assetProvider("relative", [{ url: "unfinished.mp4", mimeType: "video/mp4" }]),
    assetProvider("valid", videoResult().videos),
  ];
  const result = await runGenerateVideo({
    cfg: videoConfig({ primary: "relative/vid-v1", fallbacks: ["valid/vid-v2"] }),
  });
  expect(result.provider).toBe("valid");
  expectSkipped(result, "relative", /invalid hosted URL at index 0/);
});

it("falls back for malformed inline video data", async () => {
  providers = [
    assetProvider("inline", [{ url: "data:video/mp4;base64,!", mimeType: "video/mp4" }]),
    assetProvider("valid", videoResult().videos),
  ];
  const result = await runGenerateVideo({
    cfg: videoConfig({ primary: "inline/vid-v1", fallbacks: ["valid/vid-v2"] }),
  });
  expect(result.provider).toBe("valid");
  expect(result.videos).toEqual(videoResult().videos);
});

it("rejects inline video over the configured byte limit before storage", async () => {
  providers = [
    assetProvider("inline", [{ url: "data:video/mp4;base64,AQID", mimeType: "video/mp4" }]),
  ];
  const cfg = {
    agents: {
      defaults: { mediaMaxMb: 2 / (1024 * 1024), mediaModels: { video: "inline/vid-v1" } },
    },
  };
  await expect(runGenerateVideo({ cfg })).rejects.toThrow(/invalid hosted URL/);
});

it("normalizes surrounding whitespace without rewriting a signed hosted URL", async () => {
  const url = "https://example.com/video.mp4?signature=a%2Bb&key=A%20B";
  providers = [assetProvider("signed", [{ url: `  ${url}  `, mimeType: "video/mp4" }])];
  const result = await runGenerateVideo();
  expect(result.provider).toBe("signed");
  expect(result.videos[0]?.url).toBe(url);
});

it("keeps usable video bytes without an invalid fallback URL", async () => {
  const video = { buffer: Buffer.from("mp4-bytes"), mimeType: "video/mp4" };
  providers = [assetProvider("bytes", [{ ...video, url: "unfinished.mp4" }])];
  expect((await runGenerateVideo()).videos).toEqual([video]);
});

it("uses a provider URL when the same video asset has an empty buffer", async () => {
  providers = [
    assetProvider("url-provider", [
      {
        buffer: Buffer.alloc(0),
        url: "https://example.com/generated.mp4",
        mimeType: "video/mp4",
      },
    ]),
  ];
  const result = await runGenerateVideo();
  expect(result.videos[0]).toEqual({
    url: "https://example.com/generated.mp4",
    mimeType: "video/mp4",
  });
});

it("overlays selected-model capabilities before option guards and normalization", async () => {
  let seenCapabilityLookupTimeoutMs: number | undefined;
  let seenCapabilityLookupProviderOptions: Record<string, unknown> | undefined;
  const requests = useCapturingProvider({
    id: "openrouter",
    capabilities: {
      providerOptions: {},
      generate: {
        supportsResolution: true,
        resolutions: ["1080P"],
        supportedDurationSeconds: [8],
        supportsAudio: true,
      },
    },
    resolveModelCapabilities: async (ctx) => {
      seenCapabilityLookupTimeoutMs = ctx.timeoutMs;
      seenCapabilityLookupProviderOptions = ctx.providerOptions;
      return {
        providerOptions: { seed: "number", draft: "boolean", camera_fixed: "boolean" },
        generate: {
          supportsResolution: true,
          supportsAspectRatio: true,
          resolutions: ["720P"],
          supportedDurationSeconds: [4, 6, 8],
          supportsAudio: false,
        },
      };
    },
  });
  const result = await runGenerateVideo({
    durationSeconds: 5.4,
    providerOptions: { seed: 42, draft: true, camera_fixed: false },
    resolution: "720P",
    aspectRatio: "9:16",
    audio: true,
    timeoutMs: 120_000,
  });
  expect(result.attempts).toEqual([]);
  expect(requests[0]).toMatchObject({
    durationSeconds: 6,
    providerOptions: { seed: 42, draft: true, camera_fixed: false },
    resolution: "720P",
    aspectRatio: "9:16",
    size: undefined,
    audio: undefined,
    timeoutMs: 120_000,
  });
  expect(seenCapabilityLookupTimeoutMs).toBe(5_000);
  expect(seenCapabilityLookupProviderOptions).toEqual({
    seed: 42,
    draft: true,
    camera_fixed: false,
  });
  expect(result.ignoredOverrides).toEqual([{ key: "audio", value: true }]);
  expect(result.normalization).toEqual({
    durationSeconds: { requested: 5.4, applied: 6, supportedValues: [4, 6, 8] },
  });
  expect(result.metadata).toMatchObject({
    requestedDurationSeconds: 5.4,
    normalizedDurationSeconds: 6,
    supportedDurationSeconds: [4, 6, 8],
  });
});

it.each<Rejection>([
  [{ providerOptions: { seed: 42 } }, { providerOptions: { draft: "boolean" } }, /keys: seed/],
  [{ providerOptions: { seed: "bad" } }, { providerOptions: { seed: "number" } }, /finite number/],
  [{ inputAudios }, {}, /does not support reference audio inputs/],
  [
    { inputVideos },
    { videoToVideo: { enabled: true, maxInputVideos: 1 } },
    /does not support reference videos/,
    { videoToVideo: { enabled: false } },
  ],
  [
    { inputImages },
    { imageToVideo: { enabled: true, maxInputImages: 4 } },
    /supports at most 1 reference image\(s\), 2 requested/,
    { imageToVideo: { enabled: true, maxInputImages: 1 } },
  ],
  [{ durationSeconds: 6 }, { generate: { maxDurationSeconds: 4 } }, /at most 4s/],
  ...[0, -5, 0.4, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
    (durationSeconds): Rejection => [
      { durationSeconds },
      {},
      "durationSeconds must be a positive duration",
    ],
  ),
])("rejects request %# before provider I/O", async (request, capabilities, error, live) => {
  providers = [
    rejectingProvider("primary", {
      capabilities,
      ...(live ? { resolveModelCapabilities: async () => live } : {}),
    }),
  ];
  await expect(runGenerateVideo(request)).rejects.toThrow(error);
});

it("falls back when the primary model catalog rejects the requested mode", async () => {
  useCapturingProvider({
    capabilities: { videoToVideo: { enabled: true, maxInputVideos: 1 } },
    catalogByModel: { image: { modes: ["imageToVideo"] } },
  });
  const result = await runGenerateVideo({
    cfg: videoConfig({
      primary: "video-plugin/image",
      fallbacks: ["video-plugin/video"],
    }),
    inputVideos,
  });
  expect(result.model).toBe("video");
  expectSkipped(result, "video-plugin", /does not support video-to-video generation/u);
});

it("forwards mixed image, video, and audio references when explicitly supported", async () => {
  const requests = useCapturingProvider({
    id: "fal",
    capabilities: {
      videoToVideo: { enabled: true, maxInputImages: 9, maxInputVideos: 3, maxInputAudios: 3 },
    },
  });
  const references = {
    inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
    inputVideos,
    inputAudios,
  };
  await runGenerateVideo(references);
  expect(requests[0]).toMatchObject(references);
});

it.each([
  { images: 2, videos: 2, audios: 2, firstOverflow: "image" },
  { images: 1, videos: 2, audios: 2, firstOverflow: "video" },
  { images: 1, videos: 1, audios: 2, firstOverflow: "audio" },
  { images: 1, videos: 1, audios: 1, firstOverflow: undefined },
])(
  "checks limits for $images image, $videos video, and $audios audio references",
  async ({ images, videos, audios, firstOverflow }) => {
    const requests = useCapturingProvider({
      capabilities: {
        videoToVideo: { enabled: true, maxInputImages: 1, maxInputVideos: 1, maxInputAudios: 1 },
      },
    });
    const references = {
      inputImages: inputImages.slice(0, images),
      inputVideos: inputVideoPair.slice(0, videos),
      inputAudios: inputAudioPair.slice(0, audios),
    };

    const result = runGenerateVideo(references);
    if (firstOverflow) {
      await expect(result).rejects.toThrow(
        `supports at most 1 reference ${firstOverflow}(s), 2 requested; skipping`,
      );
      expect(requests).toHaveLength(0);
      return;
    }

    await result;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject(references);
  },
);

const referenceInputs = {
  image: {
    single: { inputImages: inputImages.slice(0, 1) },
    pair: { inputImages },
  },
  video: { single: { inputVideos }, pair: { inputVideos: inputVideoPair } },
  audio: { single: { inputAudios }, pair: { inputAudios: inputAudioPair } },
};
type ReferenceLimitCase = [kind: keyof typeof referenceInputs, policy: string, caps: Capabilities];

it.each<ReferenceLimitCase>([
  ["image", "provider fallback", { maxInputImages: 1, imageToVideo: { enabled: true } }],
  ["video", "provider fallback", { maxInputVideos: 1, videoToVideo: { enabled: true } }],
  ["audio", "provider fallback", { maxInputAudios: 1 }],
  [
    "image",
    "mode override",
    { maxInputImages: 2, imageToVideo: { enabled: true, maxInputImages: 1 } },
  ],
  [
    "video",
    "mode override",
    { maxInputVideos: 2, videoToVideo: { enabled: true, maxInputVideos: 1 } },
  ],
  ["audio", "mode override", { maxInputAudios: 2, generate: { maxInputAudios: 1 } }],
])("enforces the %s reference limit from %s", async (kind, _policy, capabilities) => {
  const requests = useCapturingProvider({ capabilities });
  const { single, pair } = referenceInputs[kind];

  await expect(runGenerateVideo(pair)).rejects.toThrow(
    `supports at most 1 reference ${kind}(s), 2 requested; skipping`,
  );
  expect(requests).toHaveLength(0);

  await runGenerateVideo(single);
  expect(requests).toEqual([expect.objectContaining(single)]);
});

it.each<ReferenceLimitCase>([
  [
    "image",
    "explicit mode zero",
    { maxInputImages: 1, imageToVideo: { enabled: true, maxInputImages: 0 } },
  ],
  [
    "video",
    "explicit mode zero",
    { maxInputVideos: 1, videoToVideo: { enabled: true, maxInputVideos: 0 } },
  ],
  ["audio", "explicit mode zero", { maxInputAudios: 1, generate: { maxInputAudios: 0 } }],
  ["image", "missing limit", { imageToVideo: { enabled: true } }],
  ["video", "missing limit", { videoToVideo: { enabled: true } }],
])("rejects %s references with %s before dispatch", async (kind, _policy, capabilities) => {
  const requests = useCapturingProvider({ capabilities });
  await expect(runGenerateVideo(referenceInputs[kind].single)).rejects.toThrow(
    `does not support reference ${kind} inputs; skipping to avoid silent ${kind} drop`,
  );
  expect(requests).toHaveLength(0);
});

it("rejects provider results that contain undeliverable assets", async () => {
  providers = [assetProvider("video-plugin", [{ mimeType: "video/mp4" }])];
  await expect(runGenerateVideo({})).rejects.toThrow(/neither buffer nor url is set/);
});

it.each([{ supportedImageRoles: [] }, { supportedImageRoles: ["first_frame"] }])(
  "refuses an unsupported last frame with roles $supportedImageRoles before provider I/O",
  async ({ supportedImageRoles }) => {
    const requests = useCapturingProvider({
      capabilities: { imageToVideo: { enabled: true, maxInputImages: 1, supportedImageRoles } },
    });
    await expect(
      runGenerateVideo({ inputImages: [{ ...inputImages[0], role: "last_frame" }] }),
    ).rejects.toThrow(/does not support image role last_frame/u);
    expect(requests).toEqual([]);
  },
);

it.each([
  [" LAST_FRAME ", "last_frame"],
  ["customImageRole", "customImageRole"],
])("preserves role %s only on a capable fallback model", async (role, supportedRole) => {
  const requests = useCapturingProvider({
    capabilities: {
      imageToVideo: { enabled: true, maxInputImages: 1, supportedImageRoles: [supportedRole] },
    },
    resolveModelCapabilities: ({ model }) => ({
      imageToVideo: {
        enabled: true,
        supportedImageRoles: model === "supported" ? [supportedRole] : [],
      },
    }),
  });
  const result = await runGenerateVideo({
    cfg: videoConfig({
      primary: "video-plugin/unsupported",
      fallbacks: ["video-plugin/supported"],
    }),
    inputImages: [{ ...inputImages[0], role }],
  });
  expectSkipped(result, "video-plugin", /does not support image role/u);
  expect(requests).toEqual([
    expect.objectContaining({
      model: "supported",
      inputImages: [{ ...inputImages[0], role: supportedRole }],
    }),
  ]);
});

it("preserves role pass-through for third-party providers without a declaration", async () => {
  const requests = useCapturingProvider({
    capabilities: { imageToVideo: { enabled: true, maxInputImages: 1 } },
  });
  const images = [{ ...inputImages[0], role: " LAST_FRAME " }];
  await runGenerateVideo({ inputImages: images });
  expect(requests[0]?.inputImages).toEqual(images);
});

it.each([
  [undefined, undefined],
  [0.5, 1],
])("preserves duration %s rounding and omission", async (durationSeconds, expected) => {
  const requests = useCapturingProvider();
  const result = await runGenerateVideo({ durationSeconds });
  expect(requests[0]?.durationSeconds).toBe(expected);
  expect(result.normalization?.durationSeconds).toEqual(
    durationSeconds === undefined ? undefined : { requested: durationSeconds, applied: expected },
  );
});

it("ignores unsupported optional overrides per provider", async () => {
  const requests = useCapturingProvider({
    id: "openai",
    capabilities: {
      generate: {
        supportsSize: true,
        supportsDuration: false,
        maxDurationSeconds: 4,
        supportedDurationSeconds: [4],
      },
    },
  });
  const result = await runGenerateVideo({
    size: "1280x720",
    aspectRatio: "16:9",
    resolution: "720P",
    durationSeconds: 8,
    audio: false,
    watermark: false,
  });
  expect(requests[0]).toMatchObject({
    size: "1280x720",
    aspectRatio: undefined,
    resolution: undefined,
    durationSeconds: undefined,
    audio: undefined,
    watermark: undefined,
  });
  expect(result.ignoredOverrides).toEqual([
    { key: "aspectRatio", value: "16:9" },
    { key: "resolution", value: "720P" },
    { key: "audio", value: false },
    { key: "watermark", value: false },
    { key: "durationSeconds", value: 8 },
  ]);
});
