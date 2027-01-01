import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  oversizedJsonResponse,
  streamedJsonResponse,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type {
  VideoGenerationRequest,
  VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createProxyRequestModelProviderConfig } from "../test-support/model-provider-config.test-support.js";

const {
  postJsonRequestMock: post,
  fetchWithTimeoutGuardedMock: guarded,
  fetchWithTimeoutMock: fetchMock,
  resolveApiKeyForProviderMock: auth,
  resolveProviderHttpRequestConfigMock: policy,
} = getProviderHttpMocks();
let build: typeof import("./video-generation-provider.js").buildXaiVideoGenerationProvider;
beforeAll(async () => {
  ({ buildXaiVideoGenerationProvider: build } = await import("./video-generation-provider.js"));
});
installProviderHttpMockCleanup();

function request(index = 0) {
  const call = (post.mock.calls as Array<[{ url: string; body: Record<string, unknown> }]>)[
    index
  ]?.[0];
  if (!call) {
    throw new Error(`Missing video submission ${index}`);
  }
  return call;
}
function submit(response = Response.json({ request_id: "req" })) {
  post.mockResolvedValue({ response, release: vi.fn(async () => {}) });
}
beforeEach(() => submit());
function poll(payload: Record<string, unknown>) {
  fetchMock.mockResolvedValueOnce(Response.json(payload));
}
const video = { url: "https://video.example.test/video.mp4" };
const videoHeaders = { "content-type": "video/mp4" };
function complete() {
  submit();
  poll({ status: "done", video });
  fetchMock.mockResolvedValueOnce(new Response("video-bytes", { headers: videoHeaders }));
}
function asset(name: string, role?: VideoGenerationSourceAsset["role"]) {
  return { url: `https://example.com/${name}`, ...(role ? { role } : {}) };
}
const classic = "grok-imagine-video";
function generate(overrides: Partial<VideoGenerationRequest> = {}) {
  return build().generateVideo({
    provider: "xai",
    model: classic,
    prompt: "a lobster",
    cfg: {},
    ...overrides,
  });
}
const model15 = "grok-imagine-video-1.5";
const models15 = [model15, `${model15}-preview`, `${model15}-2026-05-30`, `${model15}-lite`];

it.each([
  ["provider default", undefined, undefined, 600_000, 10_000],
  ["shorter map", 30_000, undefined, 30_000, 10_000],
  ["longer map, past the old poll limit", 700_000, undefined, 700_000, 605_000],
  ["shorter explicit", 30_000, 15_000, 15_000, 10_000],
  ["longer explicit", 30_000, 120_000, 120_000, 45_000],
  ["invalid explicit falls back to map", 30_000, 0, 30_000, 10_000],
] as const)(
  "finishes one submission within the %s budget",
  async (_name, configured, timeoutMs, budget, readyAt) => {
    vi.useFakeTimers({ now: 0 });
    try {
      let released = false;
      post.mockResolvedValue({
        response: Response.json({ request_id: "req" }),
        release: async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 5_000);
          });
          released = true;
        },
      });
      fetchMock.mockImplementation(async (url) => {
        if (url === video.url) {
          return new Response("video-bytes", { headers: videoHeaders });
        }
        expect(released).toBe(true);
        return Response.json(
          Date.now() >= readyAt ? { status: "done", video } : { status: "pending" },
        );
      });
      const result = generate({
        cfg:
          configured === undefined
            ? {}
            : { timeouts: { "plugin.xai.video-generation": configured } },
        timeoutMs,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(readyAt - 9_999);
      expect(await result).toMatchObject({
        videos: [{ buffer: Buffer.from("video-bytes"), mimeType: "video/mp4" }],
        metadata: { requestId: "req" },
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(request()).toMatchObject({ timeoutMs: budget });
      const calls = fetchMock.mock.calls;
      expect(calls).toHaveLength(readyAt / 5_000 + 1);
      const independent = configured === undefined && timeoutMs === undefined;
      expect(calls.slice(0, -1).map((call) => call[2])).toEqual(
        Array.from(
          { length: readyAt / 5_000 },
          (_, index) => budget - (index + (independent ? 0 : 1)) * 5_000,
        ),
      );
      expect(calls.at(-1)?.slice(0, 3)).toEqual([
        video.url,
        { method: "GET" },
        independent ? 600_000 : budget - readyAt,
      ]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  [30_000, undefined, undefined, 30_000],
  [900_000, undefined, undefined, 900_000],
  [30_000, 600_000, undefined, 600_000],
  [30_000, 120_000, 15_000, 15_000],
] as const)(
  "resolves the request's video budget (map %i, saved %s, explicit %s)",
  async (configured, saved, timeoutMs, expected) => {
    const { generateVideo } = await import("openclaw/plugin-sdk/video-generation-runtime");
    const provider = build();
    const timeouts = { "plugin.xai.video-generation": configured };
    const videoSettings = { primary: "xai/grok-imagine-video", timeoutMs: saved };
    vi.useFakeTimers();
    try {
      complete();
      const result = await generateVideo(
        {
          cfg: { timeouts, agents: { defaults: { mediaModels: { video: videoSettings } } } },
          prompt: "a lobster",
          timeoutMs,
        },
        {
          getProvider: () => provider,
          listProviders: () => [provider],
          getProviderEnvVars: () => [],
        },
      );
      expect(result.videos).toHaveLength(1);
      expect(post).toHaveBeenCalledTimes(1);
      expect(request()).toMatchObject({ timeoutMs: expected });
      expect(fetchMock.mock.calls.map((call) => call[2])).toEqual([expected, expected]);
    } finally {
      vi.useRealTimers();
    }
  },
);

type VideoBudget = {
  unrelated?: boolean;
  scoped?: number;
  host?: number;
  env?: number;
  saved?: number;
  explicit?: number;
};
it.each<[string, boolean, VideoBudget, number, number]>([
  ["direct default", false, {}, 600_000, 600_000],
  ["direct unrelated map", false, { unrelated: true }, 600_000, 600_000],
  ["direct configured default", false, { scoped: 600_000 }, 560_000, 10_000],
  ["direct unrelated snapshot", false, { host: 600_000, unrelated: true }, 600_000, 600_000],
  ["direct empty map", false, { host: 600_000 }, 600_000, 600_000],
  ["direct environment default", false, { env: 600_000 }, 560_000, 10_000],
  ["registered default", true, {}, 560_000, 10_000],
  ["saved default", true, { saved: 600_000, scoped: 800_000 }, 560_000, 10_000],
  ["explicit default", true, { explicit: 600_000, saved: 800_000 }, 560_000, 10_000],
  ["scoped before host", true, { scoped: 700_000, host: 600_000 }, 660_000, 110_000],
  [
    "environment after invalid map",
    true,
    { scoped: 0, host: 700_000, env: 600_000 },
    560_000,
    10_000,
  ],
  ["registered unrelated snapshot", true, { unrelated: true, host: 700_000 }, 560_000, 10_000],
  ["environment", true, { env: 700_000 }, 660_000, 110_000],
])(
  "keeps the %s allowance through download",
  async (_name, registered, settings, first, download) => {
    const { generateVideo } = await import("openclaw/plugin-sdk/video-generation-runtime");
    const { createLazyXaiVideoGenerationProvider } =
      await import("./lazy-capability-provider-factories.js");
    const provider = createLazyXaiVideoGenerationProvider({
      isProviderApiKeyConfiguredAsync: async () => true,
    });
    const key = "plugin.xai.video-generation";
    const limits = (ms?: number): Record<string, number> => (ms === undefined ? {} : { [key]: ms });
    const cfg = {
      timeouts: settings.unrelated
        ? { "plugin.xai.image-generation": 5000 }
        : limits(settings.scoped),
      agents: {
        defaults: {
          mediaModels: { video: { primary: "xai/grok-imagine-video", timeoutMs: settings.saved } },
        },
      },
    };
    vi.useFakeTimers({ now: 0 });
    try {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify(limits(settings.env)));
      setRuntimeConfigSnapshot({ timeouts: limits(settings.host) });
      post.mockResolvedValue({
        response: Response.json({ request_id: "req" }),
        release: async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 40_000);
          });
        },
      });
      fetchMock.mockImplementation(async (url) => {
        if (url === video.url) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20_000);
          });
          return new Response("video-bytes", { headers: videoHeaders });
        }
        return Response.json(
          Date.now() >= 590_000 ? { status: "done", video } : { status: "pending" },
        );
      });
      const requestOptions = { cfg, timeoutMs: settings.explicit, prompt: "a lighthouse" };
      const operation = registered
        ? generateVideo(requestOptions, {
            getProvider: () => provider,
            listProviders: () => [provider],
            getProviderEnvVars: () => [],
          })
        : generate(requestOptions);
      const result = operation.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(610_000);
      if (download < 20_000) {
        expect(await result).toMatchObject({
          message: expect.stringMatching(/timed out.*xai video task req completed/i),
        });
      } else {
        expect(await result).toMatchObject({ videos: [{ buffer: Buffer.from("video-bytes") }] });
      }
      expect(post).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(112);
      expect(fetchMock.mock.calls[0]?.[2]).toBe(first);
      expect(fetchMock.mock.calls.at(-1)?.slice(0, 3)).toEqual([
        video.url,
        { method: "GET" },
        download,
      ]);
    } finally {
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  },
);

it("keeps the captured config when video setup overlaps a timeout reload", async () => {
  vi.useFakeTimers();
  const updated = { timeouts: { "plugin.xai.video-generation": 1_000 } };
  try {
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    auth.mockImplementationOnce(async () => {
      setRuntimeConfigSnapshot(updated);
      return { apiKey: "provider-key" };
    });
    complete();
    await expect(generate()).resolves.toMatchObject({
      videos: [{ buffer: Buffer.from("video-bytes") }],
    });
    complete();
    await expect(generate({ cfg: updated })).resolves.toMatchObject({
      videos: [{ buffer: Buffer.from("video-bytes") }],
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect([request(0), request(1)]).toMatchObject([{ timeoutMs: 600_000 }, { timeoutMs: 1_000 }]);
    expect(fetchMock.mock.calls.map((call) => call[2])).toEqual([600_000, 600_000, 1_000, 1_000]);
  } finally {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it("stops polling an unfinished task at the deadline without resubmitting", async () => {
  vi.useFakeTimers();
  try {
    fetchMock.mockImplementation(async () => Response.json({ status: "pending" }));
    const failure = generate({ timeoutMs: 7_500 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(7_500);
    expect(await failure).toMatchObject({
      message: "xAI video generation request req timed out after 7500ms",
    });
    expect(fetchMock.mock.calls.map((call) => call[2])).toEqual([7_500, 2_500]);
    expect(post).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the completed task ID when no time remains for the download", async () => {
  vi.useFakeTimers();
  try {
    fetchMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(1_000);
      return Response.json({ status: "done", video });
    });
    await expect(generate({ timeoutMs: 1_000 })).rejects.toThrow(
      /timed out.*xai video task req completed/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("advertises 1.5 capabilities and preserves aliases, resolution and source aspect ratio", async () => {
  const provider = build();
  const capabilities = {
    generate: {
      maxDurationSeconds: 15,
      resolutions: ["480P", "720P", "1080P"],
      supportsAspectRatio: true,
      aspectRatios: expect.arrayContaining(["21:9", "5:2"]),
    },
    imageToVideo: {
      enabled: true,
      maxInputImages: 1,
      maxDurationSeconds: 15,
      resolutions: ["480P", "720P", "1080P"],
      supportsAspectRatio: false,
      aspectRatios: [],
    },
    videoToVideo: { enabled: false },
  };
  expect(provider).toMatchObject({
    defaultModel: classic,
    models: [classic, model15],
    capabilities: {
      generate: { aspectRatios: expect.arrayContaining(["21:9", "5:2"]) },
      imageToVideo: { aspectRatios: expect.arrayContaining(["21:9", "5:2"]) },
    },
  });
  expect(provider.catalogByModel?.[model15]).toMatchObject({
    modes: ["generate", "imageToVideo"],
    capabilities,
  });
  for (const [index, model] of models15.entries()) {
    expect(
      await provider.resolveModelCapabilities?.({ provider: "xai", model, cfg: {} }),
    ).toMatchObject(capabilities);
    complete();
    const result = await generate({
      model,
      durationSeconds: 20,
      aspectRatio: index ? "21:9" : undefined,
      resolution: index ? "1080P" : undefined,
      inputImages: [asset("first.png", index ? "first_frame" : undefined)],
    });
    const body = request(index).body;
    expect(body.image).toEqual(asset("first.png"));
    expect(body).toMatchObject({ model, duration: 15, resolution: index ? "1080p" : "480p" });
    expect(body).not.toHaveProperty("aspect_ratio");
    expect(result.metadata).toMatchObject({
      requestedDurationSeconds: 20,
      normalizedDurationSeconds: 15,
    });
    expect(result.model).toBe(model);
  }
});

it.each(models15)("generates prompt-only %s at 1080p", async (model) => {
  complete();
  const result = await generate({ model, resolution: "1080P", aspectRatio: "21:9" });
  expect(request().body).toEqual({
    model,
    prompt: "a lobster",
    duration: 8,
    aspect_ratio: "21:9",
    resolution: "1080p",
  });
  expect(result.videos[0]?.buffer?.toString()).toBe("video-bytes");
});

const error15 = `xAI ${model15}`;
it.each<[Partial<VideoGenerationRequest>, string]>([
  [{ durationSeconds: 0.4 }, "durationSeconds must be a positive duration"],
  [
    { inputImages: [asset("ref.png", "reference_image"), asset("first.png", "first_frame")] },
    "xAI reference-image video generation requires every image role to be reference_image.",
  ],
  [
    { model: models15[1], inputImages: [asset("ref.png", "reference_image")] },
    `${error15} supports only an ordinary or first_frame image.`,
  ],
  [
    { model: models15[2], inputImages: [asset("first.png"), asset("second.png", "first_frame")] },
    "xAI image-to-video generation supports at most one first-frame image.",
  ],
  [
    { model: model15, inputVideos: [asset("input.mp4")] },
    `${error15} does not support video inputs.`,
  ],
])("rejects unsupported input %j before auth and submission", async (input, error) => {
  await expect(generate(input)).rejects.toThrow(error);
  expect(auth).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("carries configured private-network and dispatcher policy through submit, poll and download", async () => {
  const dispatcherPolicy = { proxyUrl: "http://proxy.example:3128" };
  policy.mockImplementationOnce((params) => ({
    baseUrl: params.baseUrl ?? params.defaultBaseUrl,
    allowPrivateNetwork: true,
    headers: new Headers(omitNullRequestHeaders(params.defaultHeaders)),
    dispatcherPolicy: dispatcherPolicy as never,
  }));
  complete();
  await generate({ cfg: createProxyRequestModelProviderConfig("xai") });
  expect(policy.mock.calls[0]?.[0]).not.toHaveProperty("allowPrivateNetwork");
  expect(request()).toMatchObject({ allowPrivateNetwork: true, dispatcherPolicy });
  expect(guarded.mock.calls.map((call) => call[4])).toMatchObject(
    ["xai-video-status", "xai-video-download"].map((auditContext) => ({
      ssrfPolicy: { allowPrivateNetwork: true },
      dispatcherPolicy,
      auditContext,
    })),
  );
});

it("returns the hosted video above the configured media cap", async () => {
  poll({ status: "done", video });
  fetchMock.mockResolvedValueOnce(new Response("too-large", { headers: videoHeaders }));
  await expect(
    generate({ cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } } }),
  ).resolves.toMatchObject({ videos: [video] });
});
it("bounds an unbounded poll JSON body and cancels the stream", async () => {
  const oversized = oversizedJsonResponse();
  submit(streamedJsonResponse({ request_id: "req_poll_oversized" }));
  fetchMock.mockResolvedValueOnce(oversized.response);
  await expect(generate()).rejects.toThrow(
    "xAI video generation response: JSON response exceeds 16777216 bytes",
  );
  expect(oversized.state.canceled).toBe(true);
  expect(oversized.state.enqueuedBytes).toBeLessThan(64 * 1024 * 1024);
});
it.each(["[]", "<html>Unexpected token < in JSON</html>"])(
  "wraps invalid create body %s",
  async (body) => {
    submit(new Response(body));
    await expect(generate()).rejects.toThrow("xAI video generation response malformed");
  },
);
it.each([
  [{ status: "cancelled" }, "xAI video generation cancelled"],
  [{ status: "done", video: {} }, "xAI video generation response malformed"],
] as const)("rejects terminal poll payload %j", async (payload, error) => {
  poll(payload);
  await expect(generate()).rejects.toThrow(error);
});

it.each<[string, Partial<VideoGenerationRequest>, Record<string, unknown>, string[], string]>([
  [
    "generate",
    {
      aspectRatio: "5:2",
      inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
    },
    { image: { url: expect.stringMatching(/^data:image\/png;base64,/u) }, resolution: "480p" },
    ["reference_images", "aspect_ratio"],
    "generations",
  ],
  [
    "referenceToVideo",
    {
      durationSeconds: 12,
      aspectRatio: "9:16",
      resolution: "720P",
      inputImages: [asset("subject.png", "reference_image"), asset("style.png", "reference_image")],
    },
    {
      reference_images: [asset("subject.png"), asset("style.png")],
      duration: 10,
      aspect_ratio: "9:16",
      resolution: "720p",
    },
    ["image"],
    "generations",
  ],
  [
    "edit",
    { aspectRatio: "21:9", inputVideos: [asset("input.mp4")] },
    { video: asset("input.mp4") },
    ["aspect_ratio", "resolution", "duration"],
    "edits",
  ],
  [
    "extend",
    {
      durationSeconds: 15,
      aspectRatio: "9:16",
      resolution: "1080P",
      inputVideos: [asset("input.mp4")],
    },
    { video: asset("input.mp4"), duration: 10 },
    ["aspect_ratio", "resolution"],
    "extensions",
  ],
])("sends the %s request", async (mode, input, body, absent, endpoint) => {
  complete();
  const { metadata } = await generate(input);
  expect(metadata?.mode).toBe(mode);
  if (mode === "extend" || mode === "referenceToVideo") {
    expect(metadata).toMatchObject({
      requestedDurationSeconds: input.durationSeconds,
      normalizedDurationSeconds: 10,
    });
  } else {
    expect(metadata).not.toHaveProperty("requestedDurationSeconds");
    expect(metadata).not.toHaveProperty("normalizedDurationSeconds");
  }
  expect(request().url).toBe(`https://api.x.ai/v1/videos/${endpoint}`);
  for (const [key, value] of Object.entries(body)) {
    expect(request().body[key]).toEqual(value);
  }
  for (const key of absent) {
    expect(request().body).not.toHaveProperty(key);
  }
});

it.each([10, 12])(
  "preserves the applied reference-image duration for a %ss request",
  async (durationSeconds) => {
    const { generateVideo } = await import("openclaw/plugin-sdk/video-generation-runtime");
    const provider = build();
    complete();
    const result = await generateVideo(
      {
        cfg: {},
        modelOverride: `xai/${classic}`,
        prompt: "a lobster",
        inputImages: [asset("ref.png", "reference_image")],
        durationSeconds,
      },
      { getProvider: () => provider, listProviders: () => [provider] },
    );
    expect(request().body.duration).toBe(10);
    expect(result.metadata?.mode).toBe("referenceToVideo");
    if (durationSeconds === 10) {
      expect(result.metadata).not.toHaveProperty("normalizedDurationSeconds");
      expect(result.metadata).not.toHaveProperty("requestedDurationSeconds");
    } else {
      expect(result.metadata).toMatchObject({
        requestedDurationSeconds: 12,
        normalizedDurationSeconds: 10,
      });
    }
  },
);

it.each<[string, VideoGenerationSourceAsset[], string, boolean]>([
  [classic, [], "21:9", true],
  [classic, [], "5:2", true],
  [classic, [asset("ref.png", "reference_image")], "5:2", true],
  [classic, [asset("first.png")], "21:9", false],
  [classic, [asset("first.png", "first_frame")], "9:16", false],
  [model15, [asset("first.png")], "5:2", false],
])("%s, images %j, ratio %s: applied=%s", async (model, inputImages, aspectRatio, applied) => {
  const { generateVideo } = await import("openclaw/plugin-sdk/video-generation-runtime");
  const provider = build();
  complete();
  const result = await generateVideo(
    { cfg: {}, modelOverride: `xai/${model}`, prompt: "a lobster", inputImages, aspectRatio },
    { getProvider: () => provider, listProviders: () => [provider] },
  );
  expect(result.ignoredOverrides).toEqual(
    applied ? [] : [{ key: "aspectRatio", value: aspectRatio }],
  );
  if (applied) {
    expect(request().body.aspect_ratio).toBe(aspectRatio);
  } else {
    expect(request().body).not.toHaveProperty("aspect_ratio");
  }
});
