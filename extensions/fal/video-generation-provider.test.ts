import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import * as providerAuth from "openclaw/plugin-sdk/provider-auth-runtime";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { generateVideo as generateRuntimeVideo } from "openclaw/plugin-sdk/video-generation-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFalVideoGenerationProvider } from "./video-generation-provider.js";

const { fetchGuardMock } = vi.hoisted(() => ({ fetchGuardMock: vi.fn() }));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchGuardMock,
}));

const queueSubmission = {
  request_id: "req-123",
  status_url: "https://queue.fal.run/fal-ai/minimax/requests/req-123/status",
  response_url: "https://queue.fal.run/fal-ai/minimax/requests/req-123",
};
const videoUrl = "https://fal.run/files/video.mp4";
const rawVideoUrl = "https://fal.run/files/raw-output.mp4";
const referenceModel = "bytedance/seedance-2.0/fast/reference-to-video";
const heygenImageError =
  "HeyGen Video Agent does not support reference images. Remove the image or choose a video model that supports images.";
const mediaCap = { agents: { defaults: { mediaMaxMb: 0.000001 } } };
const references = (kind: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ url: `https://example.com/${kind}-${index}` }));
const dataUrl = (kind: string, mimeType: string) =>
  `data:${mimeType};base64,${Buffer.from(`local-${kind}`).toString("base64")}`;
const mixedReferences = (url: string, kind: string, mimeType: string) => [
  { url },
  { buffer: Buffer.from(`local-${kind}`), mimeType },
];

function generateVideo(request: Partial<VideoGenerationRequest> = {}) {
  return buildFalVideoGenerationProvider().generateVideo({
    provider: "fal",
    model: "fal-ai/minimax/video-01-live",
    prompt: "Animate this",
    cfg: {},
    ...request,
  });
}

async function expectRejected(request: Partial<VideoGenerationRequest>, message: string) {
  await expect(generateVideo(request)).rejects.toThrow(message);
}

function runtimeWithProvider(provider: ReturnType<typeof buildFalVideoGenerationProvider>) {
  return {
    getProvider: (id: string | undefined) => (id === provider.id ? provider : undefined),
    listProviders: () => [provider],
    getProviderEnvVars: () => [],
    log: { debug: vi.fn(), warn: vi.fn() },
  };
}

describe("fal video generation provider", () => {
  it.each(["fal-ai/minimax/video-01-live", "fal-ai/heygen/v2/video-agent"])(
    "lists prompt controls and honors reference-image support for %s",
    async (model) => {
      const provider = buildFalVideoGenerationProvider();
      expect(provider.catalogByModel?.[model]?.capabilities).toEqual({
        generate: {
          maxVideos: 1,
          supportsResolution: false,
          supportsAspectRatio: false,
          supportsSize: false,
          supportsDuration: false,
          supportsAudio: false,
        },
      });

      mockCompletedFalVideoJob();
      const image = "https://example.com/frame.png";
      const generation = generateRuntimeVideo(
        {
          cfg: { agents: { defaults: { mediaModels: { video: `fal/${model}` } } } },
          modelOverride: `fal/${model}`,
          prompt: "Animate this",
          inputImages: [{ url: image }],
        },
        runtimeWithProvider(provider),
      );
      if (model === "fal-ai/heygen/v2/video-agent") {
        await expect(generation).rejects.toMatchObject({ message: heygenImageError });
        expect(fetchGuardMock).not.toHaveBeenCalled();
        return;
      }
      await generation;
      expect(requireFetchGuardCall(1).url).toBe(`https://queue.fal.run/${model}/image-to-video`);
      expect(getSubmitBody()).toEqual({ prompt: "Animate this", image_url: image });
    },
  );

  it("lists custom forwarding controls and complete model capabilities", () => {
    const provider = buildFalVideoGenerationProvider();
    expect(provider.capabilities.generate).toMatchObject({
      supportsSize: true,
      supportsAspectRatio: true,
      supportsResolution: true,
      supportsDuration: true,
    });
    const catalogCapabilities = (model: string) =>
      provider.catalogByModel?.[model]?.capabilities ?? provider.capabilities;
    expect(catalogCapabilities("fal-ai/wan/v2.2-a14b/image-to-video").imageToVideo).toMatchObject({
      maxInputImages: 1,
      supportedImageRoles: ["first_frame"],
    });
    const reference = catalogCapabilities(referenceModel);
    for (const mode of ["imageToVideo", "videoToVideo"] as const) {
      expect(reference[mode]).toMatchObject({
        maxInputImages: 9,
        maxInputAudios: 3,
        maxInputImagesByModel: { [referenceModel]: 9 },
        maxInputAudiosByModel: { [referenceModel]: 3 },
        supportedImageRoles: ["reference_image"],
      });
    }
    expect(reference.videoToVideo).toMatchObject({
      maxInputVideos: 3,
      maxInputVideosByModel: { [referenceModel]: 3 },
    });
  });

  it("keeps MiniMax Live untagged images distinct from explicit frame roles", async () => {
    await expect(
      generateRuntimeVideo(
        {
          cfg: {},
          modelOverride: "fal/fal-ai/minimax/video-01-live",
          prompt: "Animate this",
          inputImages: [{ url: "https://example.com/frame.png", role: "first_frame" }],
        },
        runtimeWithProvider(buildFalVideoGenerationProvider()),
      ),
    ).rejects.toThrow(/does not support image role first_frame/u);
    expect(fetchGuardMock).not.toHaveBeenCalled();
  });

  it.each([
    "bytedance/seedance-2.0/fast/text-to-video",
    "bytedance/seedance-2.0/text-to-video",
    "fal-ai/kling-video/v2.1/master/text-to-video",
    "fal-ai/wan/v2.2-a14b/text-to-video",
  ])("lists only prompt generation and rejects both image forms on %s", async (model) => {
    const provider = buildFalVideoGenerationProvider();
    expect(provider.catalogByModel?.[model]?.modes).toEqual(["generate"]);
    for (const role of [undefined, "first_frame"] as const) {
      const inputImages = [{ url: "https://example.com/frame.png", role }];
      await expect(
        generateRuntimeVideo(
          { cfg: {}, modelOverride: `fal/${model}`, prompt: "Animate this", inputImages },
          runtimeWithProvider(provider),
        ),
      ).rejects.toThrow(/does not support image-to-video generation/u);
      await expectRejected({ model, inputImages }, "does not support reference images");
    }
    expect(fetchGuardMock).not.toHaveBeenCalled();
  });

  it.each([
    "bytedance/seedance-2.0/fast/image-to-video",
    "bytedance/seedance-2.0/image-to-video",
    "fal-ai/wan/v2.2-a14b/image-to-video",
  ])("requires a starting image for %s and skips it for prompt-only fallback", async (model) => {
    const provider = buildFalVideoGenerationProvider();
    expect(provider.catalogByModel?.[model]?.modes).toEqual(["imageToVideo"]);
    await expectRejected({ model }, "requires a starting image");
    expect(fetchGuardMock).not.toHaveBeenCalled();
    const fallback = model.replace("/image-to-video", "/text-to-video");
    const video = { primary: `fal/${model}`, fallbacks: [`fal/${fallback}`] };
    mockCompletedFalVideoJob();
    await generateRuntimeVideo(
      {
        cfg: { agents: { defaults: { mediaModels: { video } } } },
        prompt: "Animate this",
        autoProviderFallback: false,
      },
      runtimeWithProvider(provider),
    );
    expect(requireFetchGuardCall(1).url).toBe(`https://queue.fal.run/${fallback}`);
    expect(getSubmitBody()).toEqual({ prompt: "Animate this" });
  });

  it("preserves explicit first-frame forwarding for an unlisted endpoint", async () => {
    const provider = buildFalVideoGenerationProvider();
    const image = "https://example.com/frame.png";
    mockCompletedFalVideoJob();
    await generateRuntimeVideo(
      {
        cfg: {},
        modelOverride: "fal/fal-ai/unlisted/text-to-video",
        prompt: "Animate this",
        inputImages: [{ url: image, role: "first_frame" }],
      },
      runtimeWithProvider(provider),
    );
    expect(getSubmitBody()).toMatchObject({ image_url: image });
  });

  it("rejects HeyGen reference images before direct provider submission", async () => {
    mockCompletedFalVideoJob();
    await expect(
      generateVideo({
        model: "fal-ai/heygen/v2/video-agent",
        inputImages: [{ url: "https://example.com/frame.png" }],
      }),
    ).rejects.toMatchObject({ message: heygenImageError });
    expect(fetchGuardMock).not.toHaveBeenCalled();
  });

  it("rejects a duration that rounds to zero before submission", async () => {
    mockFalProviderRuntime();
    await expect(
      generateVideo({ model: "bytedance/seedance-2.0/fast/text-to-video", durationSeconds: 0.4 }),
    ).rejects.toThrow("durationSeconds must be a positive duration");
    expect(fetchGuardMock).not.toHaveBeenCalled();
  });

  it.each<{
    model: string;
    ignored: string[];
    controls: Record<string, unknown>;
    image?: boolean;
    resolution?: string;
    durationSeconds?: number;
  }>([
    ...["fal-ai/minimax/video-01-live", "fal-ai/heygen/v2/video-agent"].map((model) => ({
      model,
      ignored: ["size", "aspectRatio", "resolution", "audio", "durationSeconds"],
      controls: {},
    })),
    {
      model: "fal-ai/custom/text-to-video",
      ignored: ["audio"],
      controls: { size: "1280x720", aspect_ratio: "16:9", resolution: "480P", duration: 8 },
    },
    {
      model: "fal-ai/kling-video/v2.1/master/text-to-video",
      ignored: ["size", "resolution", "audio"],
      controls: { aspect_ratio: "16:9", duration: "10" },
    },
    ...["text-to-video", "image-to-video"].map((mode) => ({
      model: `fal-ai/wan/v2.2-a14b/${mode}`,
      image: mode === "image-to-video",
      ignored: ["size", "audio"],
      resolution: mode === "image-to-video" ? "1080P" : "480P",
      durationSeconds: mode === "image-to-video" ? 12 : 8,
      controls: {
        aspect_ratio: "16:9",
        resolution: mode === "image-to-video" ? "720p" : "480p",
        num_frames: mode === "image-to-video" ? 160 : 128,
        frames_per_second: 16,
      },
    })),
    ...[false, true].map((fast) => ({
      model: `bytedance/seedance-2.0/${fast ? "fast/" : ""}text-to-video`,
      ignored: fast ? ["size", "resolution"] : ["size"],
      resolution: "4K",
      controls: {
        aspect_ratio: "16:9",
        ...(!fast ? { resolution: "4k" } : {}),
        duration: "8",
        generate_audio: true,
      },
    })),
    ...(
      [
        ["2.0/mini", "1080P", "720p", "15"],
        ["2.0/us", "4K", "4k", "15"],
        ["2.5", "4K", "4k", "30"],
        ["2.5/flash", "1080P", "720p", "30"],
        ["2.5/us", "4K", "4k", "30"],
        ["2.6", "480P", "720p", "30"],
        ["2.6/flash", "1080P", "1080p", "30"],
      ] as const
    ).flatMap(([version, resolution, sentResolution, sentDuration]) =>
      ["text-to-video", "image-to-video"].map((mode) => {
        const image = mode === "image-to-video";
        const fixedFraming = image && !version.startsWith("2.0");
        return {
          model: `bytedance/seedance-${version}/${mode}`,
          image,
          ignored: fixedFraming ? ["size", "aspectRatio"] : ["size"],
          resolution,
          durationSeconds: 30,
          controls: {
            ...(fixedFraming ? {} : { aspect_ratio: "16:9" }),
            resolution: sentResolution,
            duration: sentDuration,
            generate_audio: true,
          },
        };
      }),
    ),
  ])(
    "maps supported controls and reports ignored overrides for $model",
    async ({ model, ignored, controls, image, resolution = "480P", durationSeconds = 8 }) => {
      mockCompletedFalVideoJob();
      const imageUrl = "https://example.test/frame.png";
      const result = await generateRuntimeVideo(
        {
          cfg: { agents: { defaults: { mediaModels: { video: `fal/${model}` } } } },
          prompt: "Animate this",
          size: "1280x720",
          aspectRatio: "16:9",
          resolution,
          durationSeconds,
          audio: true,
          ...(image ? { inputImages: [{ url: imageUrl }] } : {}),
        },
        runtimeWithProvider(buildFalVideoGenerationProvider()),
      );
      expect(result.ignoredOverrides.map((override) => override.key)).toEqual(ignored);
      if (model === "fal-ai/kling-video/v2.1/master/text-to-video") {
        expect(result.normalization?.durationSeconds).toEqual({
          requested: 8,
          applied: 10,
          supportedValues: [5, 10],
        });
      }
      if (resolution === "4K" && ignored.includes("resolution")) {
        expect(result.ignoredOverrides).toContainEqual({ key: "resolution", value: "4K" });
      }
      expect(getSubmitBody()).toEqual({
        prompt: "Animate this",
        ...controls,
        ...(image ? { image_url: imageUrl } : {}),
      });
    },
  );

  function mockFalProviderRuntime() {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "fal-key",
      source: "env",
      mode: "api-key",
    });
  }

  function releasedJson(value: unknown) {
    return { response: Response.json(value), release: vi.fn(async () => {}) };
  }

  function releasedVideo(contentType = "video/mp4", bytes = "mp4-bytes") {
    return {
      response: new Response(Buffer.from(bytes), {
        headers: { "content-type": contentType },
      }),
      release: vi.fn(async () => {}),
    };
  }

  function mockQueueResult(payload: unknown) {
    mockFalProviderRuntime();
    fetchGuardMock
      .mockResolvedValueOnce(releasedJson(queueSubmission))
      .mockResolvedValueOnce(releasedJson({ status: "COMPLETED" }))
      .mockResolvedValueOnce(releasedJson(payload));
  }

  function mockCompletedFalVideoJob(
    download = releasedVideo(),
    responseExtras: Record<string, unknown> = {},
  ) {
    mockQueueResult({
      status: "COMPLETED",
      response: { video: { url: videoUrl }, ...responseExtras },
    });
    fetchGuardMock.mockResolvedValueOnce(download);
  }

  function requireFetchGuardCall(callNumber: number): { init?: RequestInit; url?: string } {
    const request = fetchGuardMock.mock.calls[callNumber - 1]?.[0];
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error(`expected fal fetch guard request ${callNumber}`);
    }
    return request as { init?: RequestInit; url?: string };
  }

  function getSubmitBody(): Record<string, unknown> {
    const body = requireFetchGuardCall(1).init?.body;
    if (typeof body !== "string") {
      throw new Error("expected fal submit JSON body");
    }
    return JSON.parse(body) as Record<string, unknown>;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    fetchGuardMock.mockReset();
  });

  it.each([
    {
      shape: "top-level video",
      payload: { video: { url: rawVideoUrl }, prompt: "A calm harbor at sunrise", seed: 443600358 },
    },
    {
      shape: "top-level videos",
      payload: {
        video: {},
        videos: [{}, { url: rawVideoUrl }],
        prompt: "A calm harbor at sunrise",
        seed: 443600358,
      },
    },
    {
      shape: "response envelope with competing top-level output",
      payload: {
        video: { url: "https://fal.run/files/ignored-raw.mp4" },
        prompt: "Ignored outer prompt",
        seed: 1,
        response: {
          video: { url: rawVideoUrl },
          videos: [{ url: "https://fal.run/files/ignored-list.mp4" }],
          prompt: "A calm harbor at sunrise",
          seed: 443600358,
        },
      },
    },
  ])("parses completed fal queue results with $shape", async ({ payload }) => {
    mockQueueResult(payload);
    fetchGuardMock.mockResolvedValueOnce(releasedVideo());

    const result = await generateVideo({
      model: "fal-ai/wan/v2.2-a14b/image-to-video",
      inputImages: references("image", 1),
    });

    expect(result.videos[0]?.url).toBe(rawVideoUrl);
    expect(result.metadata).toEqual({
      requestId: "req-123",
      prompt: "A calm harbor at sunrise",
      seed: 443600358,
    });
  });

  it("returns URL-only videos when generated video downloads exceed the configured media cap", async () => {
    mockCompletedFalVideoJob(releasedVideo("video/mp4", "too-large"));

    const result = await generateVideo({
      prompt: "A spaceship emerges from the clouds",
      durationSeconds: 5,
      aspectRatio: "16:9",
      resolution: "720P",
      cfg: mediaCap,
    });

    expect(requireFetchGuardCall(1).url).toBe("https://queue.fal.run/fal-ai/minimax/video-01-live");
    expect(getSubmitBody()).toEqual({ prompt: "A spaceship emerges from the clouds" });
    expect(result.videos).toEqual([
      { url: videoUrl, mimeType: "video/mp4", fileName: "video-1.mp4" },
    ]);
  });

  it("rejects malformed generated video downloads instead of returning URL-only videos", async () => {
    mockCompletedFalVideoJob(releasedVideo("application/json", '{"error":"denied"}'));

    await expectRejected(
      { cfg: mediaCap },
      "fal generated video download: malformed video response",
    );
  });

  it("wraps malformed successful fal submit responses", async () => {
    mockFalProviderRuntime();
    fetchGuardMock.mockResolvedValueOnce(releasedJson([]));

    await expect(generateVideo()).rejects.toThrow("fal video generation response malformed");
  });

  it("wraps non-JSON successful fal submit responses", async () => {
    mockFalProviderRuntime();
    fetchGuardMock.mockResolvedValueOnce({
      response: new Response("<html><body>Bad Gateway</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
      release: vi.fn(async () => {}),
    });

    await expect(generateVideo()).rejects.toThrow("fal video generation response malformed");
  });

  it.each([
    [{}, "fal video generation response malformed"],
    [{ status: "ALMOST_DONE" }, "fal video generation response malformed"],
    [{ status: "COMPLETED", error: "The image link has expired." }, "The image link has expired."],
  ])("rejects status %j immediately", async (response, message) => {
    mockFalProviderRuntime();
    fetchGuardMock
      .mockResolvedValueOnce(releasedJson(queueSubmission))
      .mockResolvedValueOnce(releasedJson(response));

    await expect(generateVideo()).rejects.toThrow(message);
    expect(fetchGuardMock).toHaveBeenCalledTimes(2);
  });

  it("names the submitted request when a status check times out", async () => {
    mockFalProviderRuntime();
    fetchGuardMock
      .mockResolvedValueOnce(releasedJson(queueSubmission))
      .mockRejectedValueOnce(new DOMException("request timed out", "TimeoutError"));

    await expect(generateVideo()).rejects.toThrow(
      "fal video generation request req-123: request timed out (last status: unknown)",
    );
  });

  it("caps oversized fal queue operation deadlines", async () => {
    mockFalProviderRuntime();
    let monotonicMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
    fetchGuardMock
      .mockResolvedValueOnce(releasedJson(queueSubmission))
      .mockImplementationOnce(async () => {
        monotonicMs = MAX_TIMER_TIMEOUT_MS + 1;
        return releasedJson({ status: "IN_PROGRESS" });
      });

    await expectRejected(
      { timeoutMs: Number.MAX_SAFE_INTEGER },
      "fal video generation request req-123 did not finish in time (last status: IN_PROGRESS)",
    );
    expect(fetchGuardMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ status: "COMPLETED", response: [], video: { url: videoUrl } }, "malformed"],
    [{ videos: [null] }, "malformed"],
    [{ error: "invalid queue error" }, "malformed"],
    [{}, "missing output URL"],
    [{ response: {} }, "missing output URL"],
  ])("rejects unusable fal completed results %j", async (payload, detail) => {
    mockQueueResult(payload);

    await expect(generateVideo()).rejects.toThrow(`fal video generation response ${detail}`);
    expect(fetchGuardMock).toHaveBeenCalledTimes(3);
  });

  it("drops unsupported Seedance 2 duration values before queue submission", async () => {
    mockCompletedFalVideoJob();

    await generateVideo({
      model: "bytedance/seedance-2.0/fast/text-to-video",
      prompt: "A chrome lobster drives a tiny kart across a neon pier",
      durationSeconds: 99,
    });

    expect(getSubmitBody()).not.toHaveProperty("duration");
  });

  it.each([
    {
      input: { url: "https://example.com/start-frame.png" },
      url: "https://example.com/start-frame.png",
    },
    {
      input: { buffer: Buffer.from("image"), mimeType: " \t" },
      url: "data:image/png;base64,aW1hZ2U=",
    },
  ])(
    "submits Seedance 2 image-to-video requests with a single image_url $url",
    async ({ input, url }) => {
      mockCompletedFalVideoJob();

      await generateVideo({
        model: "bytedance/seedance-2.0/fast/image-to-video",
        prompt: "Animate this product still with a slow orbit",
        durationSeconds: 6,
        inputImages: [input],
      });

      expect(getSubmitBody()).toEqual({
        prompt: "Animate this product still with a slow orbit",
        image_url: url,
        duration: "6",
      });
    },
  );

  it.each([
    referenceModel,
    "bytedance/seedance-2.0/mini/reference-to-video",
    "bytedance/seedance-2.5/flash/reference-to-video",
  ])("submits image, video, and audio URLs to %s", async (model) => {
    mockCompletedFalVideoJob(releasedVideo(), { seed: 1234 });

    const result = await generateVideo({
      model,
      prompt: "Blend @Image1, @Image2, @Video1, @Video2, and @Audio1 into one short film",
      durationSeconds: 8,
      aspectRatio: "9:16",
      resolution: "480P",
      audio: false,
      inputImages: [
        ...mixedReferences("https://example.com/reference-1.png", "image", "image/webp"),
        { buffer: Buffer.from("image") },
      ],
      inputVideos: [
        ...mixedReferences("https://example.com/reference-1.mp4", "video", "video/quicktime"),
        { buffer: Buffer.from("video"), mimeType: " " },
      ],
      inputAudios: [
        ...mixedReferences("https://example.com/reference-1.mp3", "audio", "audio/wav"),
        { buffer: Buffer.from("audio") },
      ],
    });

    expect(requireFetchGuardCall(1).url).toBe(`https://queue.fal.run/${model}`);
    expect(getSubmitBody()).toEqual({
      prompt: "Blend @Image1, @Image2, @Video1, @Video2, and @Audio1 into one short film",
      image_urls: [
        "https://example.com/reference-1.png",
        dataUrl("image", "image/webp"),
        "data:image/png;base64,aW1hZ2U=",
      ],
      video_urls: [
        "https://example.com/reference-1.mp4",
        dataUrl("video", "video/quicktime"),
        "data:video/mp4;base64,dmlkZW8=",
      ],
      audio_urls: [
        "https://example.com/reference-1.mp3",
        dataUrl("audio", "audio/wav"),
        "data:audio/mpeg;base64,YXVkaW8=",
      ],
      aspect_ratio: "9:16",
      resolution: "480p",
      duration: "8",
      generate_audio: false,
    });
    expect(result.metadata).toEqual({ requestId: "req-123", seed: 1234 });
  });

  it("rejects video, audio, and multiple image references for non-reference fal models", async () => {
    await expectRejected(
      { inputImages: references("image", 2) },
      "fal video generation supports at most one image reference.",
    );
    await expectRejected(
      { inputVideos: references("video", 1) },
      "fal video generation does not support video reference inputs.",
    );
    await expectRejected(
      { inputAudios: references("audio", 1) },
      "fal video generation does not support audio reference inputs.",
    );
  });

  it("rejects over-limit and audio-only Seedance reference-to-video requests", async () => {
    const model = referenceModel;
    await expectRejected(
      { model, inputImages: references("image", 10) },
      "fal Seedance reference-to-video supports at most 9 reference images.",
    );
    await expectRejected(
      { model, inputVideos: references("video", 4) },
      "fal Seedance reference-to-video supports at most 3 reference videos.",
    );
    await expectRejected(
      { model, inputAudios: references("audio", 4) },
      "fal Seedance reference-to-video supports at most 3 reference audios.",
    );
    await expectRejected(
      {
        model,
        inputImages: references("image", 9),
        inputVideos: references("video", 3),
        inputAudios: references("audio", 1),
      },
      "fal Seedance reference-to-video supports at most 12 total reference files.",
    );
    await expectRejected(
      { model, inputAudios: references("audio", 1) },
      "fal Seedance reference-to-video requires at least one image or video reference when audio references are provided.",
    );
  });
});
