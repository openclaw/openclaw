import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-shared";
import { resolveProviderHttpRequestConfigWithOriginTrust } from "openclaw/plugin-sdk/provider-http";
import {
  getProviderHttpMocks,
  requireFirstPostJsonRecordRequest,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { expectUnifiedModelCatalogEntries } from "openclaw/plugin-sdk/provider-test-contracts";
import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { createRequireRecord, oversizedJsonResponse } from "openclaw/plugin-sdk/test-fixtures";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { generateVideo as generateRuntimeVideo } from "openclaw/plugin-sdk/video-generation-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openrouterPlugin from "./index.js";
import {
  buildOpenRouterVideoGenerationProvider,
  listOpenRouterVideoModelCatalog,
} from "./video-generation-provider.js";

const SUPPORTED_DURATIONS_HINT = Symbol.for("openclaw.videoGeneration.supportedDurations");
const CUSTOM_BASE = "https://custom.openrouter.test/openrouter/api/v1";
const LEGACY_BASE = "https://custom.openrouter.test/api/v1";

const {
  assertOkOrThrowHttpErrorMock,
  fetchWithTimeoutGuardedMock: fetchMock,
  postJsonRequestMock: postMock,
  resolveApiKeyForProviderMock,
  resolveProviderHttpRequestConfigMock,
  waitProviderOperationPollIntervalMock: waitMock,
} = getProviderHttpMocks();

const { waitProviderOperationPollInterval } = await vi.importActual<
  typeof import("openclaw/plugin-sdk/provider-http")
>("openclaw/plugin-sdk/provider-http");

resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "openrouter-key" });
waitMock.mockResolvedValue(undefined);
resolveProviderHttpRequestConfigMock.mockImplementation((params) => {
  const result = resolveProviderHttpRequestConfigWithOriginTrust(params);
  return { ...result, dispatcherPolicy: result.dispatcherPolicy };
});

function generateVideo(
  overrides: Partial<VideoGenerationRequest> & {
    [SUPPORTED_DURATIONS_HINT]?: readonly number[];
  } = {},
) {
  return buildOpenRouterVideoGenerationProvider().generateVideo({
    provider: "openrouter",
    model: "google/veo-3.1",
    cfg: {},
    prompt: "a lobster",
    ...overrides,
  });
}

function generateWithImageRoles(
  provider: ReturnType<typeof buildOpenRouterVideoGenerationProvider>,
  inputImages: VideoGenerationRequest["inputImages"],
) {
  return generateRuntimeVideo(
    {
      cfg: customConfig(),
      modelOverride: `openrouter/${provider.defaultModel ?? "fixture-model"}`,
      prompt: "a lobster",
      inputImages,
    },
    {
      getProvider: (id) => (id === provider.id ? provider : undefined),
      listProviders: () => [provider],
      getProviderEnvVars: () => [],
      log: { debug: vi.fn(), warn: vi.fn() },
    },
  );
}

function customConfig(request?: ModelProviderConfig["request"], baseUrl = CUSTOM_BASE) {
  return { models: { providers: { openrouter: { baseUrl, models: [], request } } } };
}

function catalogContext(
  config: Parameters<typeof listOpenRouterVideoModelCatalog>[0]["config"],
  apiKey = "OPENROUTER_API_KEY",
  discoveryApiKey = "resolved-openrouter-key",
) {
  return {
    config,
    env: {},
    resolveProviderApiKey: () => ({ apiKey, discoveryApiKey }),
    resolveProviderAuth: () => ({
      apiKey,
      discoveryApiKey,
      mode: "api_key" as const,
      source: "env" as const,
    }),
  };
}

async function endOfFailedJob(waitLateMs = 0) {
  vi.useFakeTimers();
  waitMock.mockImplementation(({ deadline, pollIntervalMs }) =>
    waitProviderOperationPollInterval({ deadline, pollIntervalMs: pollIntervalMs + waitLateMs }),
  );
  postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
  const startedAtMs = Date.now();
  try {
    const end = generateVideo({ timeoutMs: 12_000 }).catch((error: unknown) => ({
      error,
      afterMs: Date.now() - startedAtMs,
    }));
    await vi.runAllTimersAsync();
    return await end;
  } finally {
    vi.useRealTimers();
    waitMock.mockResolvedValue(undefined);
  }
}

function resetVideoMocks() {
  assertOkOrThrowHttpErrorMock.mockClear();
  fetchMock.mockReset();
  postMock.mockReset();
  resolveApiKeyForProviderMock.mockClear();
  resolveProviderHttpRequestConfigMock.mockClear();
  waitMock.mockClear();
}

function completedVideoJob(url = "/api/v1/videos/job-123/content?index=0") {
  return {
    id: "job-123",
    polling_url: "/api/v1/videos/job-123",
    status: "completed",
    unsigned_urls: [url],
  };
}

function pendingVideoJob(polling_url = "/api/v1/videos/job-123") {
  return { id: "job-123", polling_url, status: "in_progress" };
}

function bodyCutByTimeout() {
  return new ReadableStream({
    start: (stream) => stream.error(new DOMException("request timed out", "TimeoutError")),
  });
}

function releasedJson(value: unknown) {
  return released(Response.json(value));
}

function released(response: Response) {
  return { response, release: vi.fn(async () => {}) };
}

function mockCatalog(data: unknown[]) {
  fetchMock.mockResolvedValueOnce(releasedJson({ data }));
}

function releasedOversizedJsonStream() {
  return {
    ...oversizedJsonResponse({ chunkCount: 2, chunkSize: 16 * 1024 * 1024 + 1 }),
    release: vi.fn(async () => {}),
  };
}

function releasedVideo(params = { contentType: "video/mp4", bytes: "mp4-bytes" }) {
  return released(
    new Response(Buffer.from(params.bytes), {
      headers: { "content-type": params.contentType },
    }),
  );
}

function mockDownload(
  job: unknown = completedVideoJob(),
  media?: Parameters<typeof releasedVideo>[0],
) {
  postMock.mockResolvedValue(releasedJson(job));
  const response = releasedVideo(media);
  fetchMock.mockResolvedValueOnce(response);
  return response;
}

function requireFetchCallHeaders(index: number): Headers {
  const { headers } = requireRecord(fetchMock.mock.calls[index]?.[1], "fetch init");
  if (!(headers instanceof Headers)) {
    throw new Error("expected OpenRouter fetch headers");
  }
  return headers;
}

const requireRecord = createRequireRecord("object", "label-not-object");

function expectFetchUrl(index: number, url: string, operation: string) {
  const call = fetchMock.mock.calls[index];
  if (!call) {
    throw new Error(`expected OpenRouter fetch call ${index + 1}`);
  }
  const [actualUrl, init, timeoutMs, fetchFn, guardOptions] = call;
  expect(actualUrl).toBe(url);
  expect(requireRecord(init, "OpenRouter fetch init").method).toBe("GET");
  expect(Number.isInteger(timeoutMs)).toBe(true);
  expect(timeoutMs).toBeGreaterThan(0);
  expect(fetchFn).toBe(fetch);
  expect(requireRecord(guardOptions, "OpenRouter fetch guard options").auditContext).toBe(
    `openrouter-video-${operation}`,
  );
}

function requireFetchGuardOptions(index: number): Record<string, unknown> {
  return requireRecord(fetchMock.mock.calls[index]?.[4], "OpenRouter fetch guard options");
}

const requirePostJsonParams = () =>
  requireFirstPostJsonRecordRequest(postMock, "OpenRouter video request");

function imagePart(bytes: string, mime = "image/png") {
  return {
    type: "image_url",
    image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` },
  };
}

describe("openrouter video generation provider", () => {
  beforeEach(clearLiveCatalogCacheForTests);

  afterEach(resetVideoMocks);

  it.each([
    [{ durationSeconds: 0.4 }, "durationSeconds must be a positive duration"],
    [{ providerOptions: { seed: 42.9 } }, "OpenRouter video seed must be an integer"],
    [
      {
        inputImages: [
          { url: "https://example.com/implicit.png" },
          { url: "https://example.com/explicit.png", role: "first_frame" },
        ],
      },
      "OpenRouter already has a first_frame image",
    ],
    [
      { inputVideos: [{ url: "https://example.com/source.mp4", mimeType: "video/mp4" }] },
      "does not support video reference inputs",
    ],
  ])("rejects invalid inputs before submission: %j", async (request, error) => {
    await expect(generateVideo(request)).rejects.toThrow(error);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("maps OpenRouter video model discovery into unified catalog rows", async () => {
    const requestOverrides = {
      allowPrivateNetwork: true,
      headers: { "X-OpenRouter-Catalog": "enabled" },
    };
    mockCatalog([
      null,
      "malformed-row",
      ["nested-array"],
      {
        id: "google/veo-3.1",
        name: "Veo 3.1",
        canonical_slug: "google/veo-3.1",
        description: "Google video generation model",
        created: 1_700_000_000,
        generate_audio: true,
        supported_aspect_ratios: ["16:9"],
        supported_durations: [5, 8],
        supported_frame_images: ["first_frame", "last_frame"],
        supported_resolutions: ["720p"],
        supported_sizes: ["1280x720"],
        allowed_passthrough_parameters: ["provider"],
        pricing_skus: { generate: "0.50" },
      },
    ]);

    const rows = await listOpenRouterVideoModelCatalog(
      catalogContext(customConfig(requestOverrides)),
    );

    expectFetchUrl(0, `${CUSTOM_BASE}/videos/models`, "models");
    expect(requireFetchCallHeaders(0).get("authorization")).toBe("Bearer resolved-openrouter-key");
    expect(requireFetchCallHeaders(0).get("x-openrouter-catalog")).toBe("enabled");
    expect(requireFetchGuardOptions(0).ssrfPolicy).toEqual({ allowPrivateNetwork: true });
    expectUnifiedModelCatalogEntries(rows, {
      provider: "openrouter",
      kind: "video_generation",
    });
    expect(rows).toEqual([
      expect.objectContaining({
        model: "google/veo-3.1",
        label: "Veo 3.1",
        source: "live",
        capabilities: expect.objectContaining({
          canonicalSlug: "google/veo-3.1",
          description: "Google video generation model",
          created: 1_700_000_000,
          pricingSkus: { generate: "0.50" },
          allowedPassthroughParameters: ["provider"],
          videoToVideo: { enabled: false },
          generate: expect.objectContaining({
            supportsAudio: true,
            supportedDurationSeconds: [5, 8],
            aspectRatios: ["16:9"],
            resolutions: ["720P"],
            sizes: ["1280x720"],
          }),
          imageToVideo: expect.objectContaining({
            enabled: true,
            maxInputImages: 2,
          }),
        }),
      }),
    ]);
  });

  it.each([
    { name: "image", inputModalities: [{ type: "image" }], enabled: true },
    { name: "text", inputModalities: [{ type: "text" }], enabled: false },
    { name: "missing", inputModalities: undefined, enabled: true },
    { name: "empty", inputModalities: [], enabled: true },
  ])("maps zero-frame $name models from input modalities", async ({ inputModalities, enabled }) => {
    mockCatalog([
      { id: "test/zero-frames", supported_frame_images: [], input_modalities: inputModalities },
    ]);

    const rows = await listOpenRouterVideoModelCatalog(catalogContext(customConfig()));
    expect(rows?.[0]?.capabilities?.imageToVideo).toEqual({
      enabled,
      maxVideos: 1,
      supportedImageRoles: ["reference_image"],
    });
  });

  it("keeps reference images out of the frame budget", async () => {
    const model = "test/one-frame";
    mockCatalog([{ id: model, supported_frame_images: ["first_frame"] }]);
    const provider = buildOpenRouterVideoGenerationProvider();
    const limit = async (inputImageRoles: string[]) => {
      const capabilities = await provider.resolveModelCapabilities?.({
        provider: "openrouter",
        model,
        cfg: customConfig(),
        inputImageRoles,
      });
      return capabilities?.imageToVideo?.maxInputImages;
    };

    expect(await limit(["reference_image", "reference_image"])).toBeGreaterThanOrEqual(2);
    expect(
      await limit(["REFERENCE_IMAGE", " Reference_Image ", "reference_image"]),
    ).toBeGreaterThanOrEqual(3);
    expect(await limit(["first_frame", "reference_image"])).toBe(1);
    expect(await limit(["first_frame", "last_frame"])).toBe(1);
  });

  it.each([
    ["non-image input", { input_modalities: [{ type: "text" }] }],
    [
      "required audio",
      { input_modalities: [{ type: "image" }], required_input_modalities: ["image", "audio"] },
    ],
    [
      "required video",
      { input_modalities: [{ type: "image" }], required_input_modalities: ["video"] },
    ],
  ])("refuses tagged references with %s", async (_name, metadata) => {
    const provider = buildOpenRouterVideoGenerationProvider();
    mockCatalog([
      {
        id: provider.defaultModel,
        supported_frame_images: [],
        ...metadata,
      },
    ]);
    mockDownload();

    await expect(
      generateWithImageRoles(provider, [
        { url: "https://example.test/reference.png", role: "reference_image" },
      ]),
    ).rejects.toThrow(/does not support reference images/u);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("submits reference images without requiring frame support", async () => {
    const provider = buildOpenRouterVideoGenerationProvider();
    mockCatalog([
      {
        id: provider.defaultModel,
        supported_frame_images: [],
        input_modalities: ["text", "image", "audio", "video"].map((type) => ({ type })),
        required_input_modalities: ["text", "image"],
      },
    ]);
    mockDownload();
    const inputImages = Array.from({ length: 5 }, (_, index) => ({
      url: `https://example.test/reference-${index}.png`,
      role: "reference_image",
    }));

    await generateWithImageRoles(provider, inputImages);

    const body = requireRecord(requirePostJsonParams().body, "OpenRouter request body");
    expect(body.input_references).toEqual(
      inputImages.map(({ url }) => ({ type: "image_url", image_url: { url } })),
    );
    expect(body).not.toHaveProperty("frame_images");
  });

  it.each(["unavailable", "missing model"])(
    "preserves a serialized last frame when discovery is %s",
    async (catalogState) => {
      const provider = buildOpenRouterVideoGenerationProvider();
      if (catalogState === "unavailable") {
        fetchMock.mockRejectedValueOnce(new Error("Catalog unavailable"));
      } else {
        mockCatalog([]);
      }
      mockDownload();
      const url = "https://example.com/last.png";
      await generateWithImageRoles(provider, [{ url, role: "last_frame" }]);
      expect(
        requireRecord(requirePostJsonParams().body, "OpenRouter request body").frame_images,
      ).toEqual([{ type: "image_url", image_url: { url }, frame_type: "last_frame" }]);
    },
  );

  it("refuses a frame excluded by the discovered model before submission", async () => {
    const provider = buildOpenRouterVideoGenerationProvider();
    mockCatalog([{ id: provider.defaultModel, supported_frame_images: ["first_frame"] }]);
    await expect(
      generateWithImageRoles(provider, [
        { url: "https://example.com/last.png", role: "last_frame" },
      ]),
    ).rejects.toThrow(/does not support image role last_frame/u);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("drops the -1 any-duration sentinel the runtime filter also drops", async () => {
    mockCatalog([
      {
        id: "bytedance/seedance-2.5",
        supported_durations: [-1, 4, 5],
        supported_frame_images: ["first_frame"],
      },
    ]);

    const rows = await listOpenRouterVideoModelCatalog(catalogContext(customConfig()));

    expect(rows).toEqual([
      expect.objectContaining({
        model: "bytedance/seedance-2.5",
        capabilities: expect.objectContaining({
          generate: expect.objectContaining({ supportedDurationSeconds: [4, 5] }),
        }),
      }),
    ]);
  });

  it("does not cache malformed catalog envelopes", async () => {
    fetchMock.mockResolvedValueOnce(releasedJson({}));
    mockCatalog([{ id: "google/veo-3.1", name: "Veo 3.1" }]);

    const ctx = catalogContext({} as never, "k", "d");

    await expect(listOpenRouterVideoModelCatalog(ctx)).rejects.toThrow(
      /OpenRouter video models request failed.*malformed JSON response/,
    );
    await expect(listOpenRouterVideoModelCatalog(ctx)).resolves.toMatchObject([
      { model: "google/veo-3.1" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("lets configured auth replace the OpenRouter catalog default", async () => {
    mockCatalog([]);

    const config = customConfig(
      { auth: { mode: "authorization-bearer", token: "test-auth" } },
      "https://openrouter.ai/api/v1",
    );
    await listOpenRouterVideoModelCatalog(catalogContext(config, "key", "test-key"));

    expect(requireFetchCallHeaders(0).get("authorization")).toBe("Bearer test-auth");
  });

  it("keys live OpenRouter video catalog cache by request policy", async () => {
    mockCatalog([{ id: "google/veo-3.1-fast", name: "Veo first policy" }]);
    mockCatalog([{ id: "google/veo-3.1-quality", name: "Veo second policy" }]);

    const fetchPolicy = (policy: string, allowPrivateNetwork: boolean) => {
      const config = customConfig({
        allowPrivateNetwork,
        headers: { "X-OpenRouter-Policy": policy },
      });
      return listOpenRouterVideoModelCatalog(catalogContext(config));
    };
    const firstRows = await fetchPolicy("first", true);
    const secondRows = await fetchPolicy("second", false);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requireFetchCallHeaders(0).get("x-openrouter-policy")).toBe("first");
    expect(requireFetchCallHeaders(1).get("x-openrouter-policy")).toBe("second");
    expect(requireFetchGuardOptions(0).ssrfPolicy).toEqual({ allowPrivateNetwork: true });
    expect(requireFetchGuardOptions(1).ssrfPolicy).toBeUndefined();
    expect(firstRows?.[0]?.model).toBe("google/veo-3.1-fast");
    expect(secondRows?.[0]?.model).toBe("google/veo-3.1-quality");
  });

  it("cancels oversized OpenRouter video catalog success bodies", async () => {
    const oversized = releasedOversizedJsonStream();
    fetchMock.mockResolvedValueOnce(oversized);

    await expect(listOpenRouterVideoModelCatalog(catalogContext(customConfig()))).rejects.toThrow(
      "OpenRouter video models request failed: JSON response exceeds 16777216 bytes",
    );
    expect(oversized.wasCanceled()).toBe(true);
    expect(oversized.release).toHaveBeenCalledOnce();
  });

  it("skips live OpenRouter video catalog discovery without an API key", async () => {
    await expect(
      listOpenRouterVideoModelCatalog({
        config: {} as never,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "OPENROUTER_API_KEY" }),
        resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "the first normalized duplicate", model: "google/veo-3.1", found: true },
    { name: "an absent model", model: "google/missing", found: false },
    { name: "an untrimmed request", model: " google/veo-3.1 ", found: false },
    { name: "an empty request", model: "", found: false },
  ])("resolves live capabilities for $name", async ({ model, found }) => {
    const requestOverrides = {
      allowPrivateNetwork: true,
      headers: { "X-OpenRouter-Capabilities": "enabled" },
    };
    mockCatalog([
      null,
      "malformed",
      [],
      {},
      { id: " " },
      { id: "google/other", supported_durations: [10] },
      {
        id: " google/veo-3.1 ",
        name: "Veo 3.1",
        generate_audio: false,
        supported_durations: [5],
        supported_resolutions: ["720p"],
        allowed_passthrough_parameters: ["seed"],
      },
      { id: "google/veo-3.1", supported_durations: [8], generate_audio: true },
    ]);

    const provider = buildOpenRouterVideoGenerationProvider();
    const capabilities = await provider.resolveModelCapabilities?.({
      provider: "openrouter",
      model,
      cfg: customConfig(requestOverrides),
      timeoutMs: 12_345,
    });

    expectFetchUrl(0, `${CUSTOM_BASE}/videos/models`, "models");
    expect(fetchMock.mock.calls[0]?.[2]).toBe(12_345);
    expect(requireFetchCallHeaders(0).get("x-openrouter-capabilities")).toBe("enabled");
    expect(requireFetchGuardOptions(0).ssrfPolicy).toEqual({ allowPrivateNetwork: true });
    if (!found) {
      expect(capabilities).toBeUndefined();
      return;
    }
    const resolvedCapabilities = requireRecord(capabilities, "resolved capabilities");
    expect(resolvedCapabilities.providerOptions).toEqual({
      callback_url: "string",
      seed: "number",
    });
    expect(resolvedCapabilities.generate).toMatchObject({
      supportsAudio: false,
      supportedDurationSeconds: [5],
      resolutions: ["720P"],
    });
  });

  it.each([
    { durationSeconds: 7, hint: undefined, expected: 8 },
    { durationSeconds: 5, hint: [5], expected: 5 },
    { durationSeconds: 5, hint: [], expected: 6 },
  ])("normalizes duration using %j", async ({ durationSeconds, hint, expected }) => {
    mockDownload();

    await generateVideo({
      durationSeconds,
      [SUPPORTED_DURATIONS_HINT]: hint,
    });

    expect(requireRecord(requirePostJsonParams().body, "OpenRouter request body").duration).toBe(
      expected,
    );
  });

  it("submits OpenRouter video jobs, polls completion, and downloads the result", async () => {
    postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
    for (const status of ["queued", "pending", "in_progress", "processing", "running"]) {
      fetchMock.mockResolvedValueOnce(releasedJson({ id: "job-123", status }));
    }
    fetchMock
      .mockResolvedValueOnce(
        releasedJson({
          id: "job-123",
          generation_id: "gen-123",
          status: "completed",
          error: "ignored completed failure",
          model: "google/veo-3.1",
          unsigned_urls: ["/api/v1/videos/job-123/content?index=0"],
          usage: { cost: 0.25, is_byok: false },
        }),
      )
      .mockResolvedValueOnce(releasedVideo());

    const requestOverrides = {
      proxy: { mode: "explicit-proxy" as const, url: "https://proxy.example" },
    };

    const { videoProviders } = await registerProviderPlugin({
      plugin: openrouterPlugin,
      id: "openrouter",
      name: "OpenRouter Provider",
    });
    const provider = requireRegisteredProvider(videoProviders, "openrouter", "video provider");
    const result = await provider.generateVideo({
      provider: "openrouter",
      model: "google/veo-3.1",
      prompt: "A chrome sphere glides across a quiet moonlit beach",
      durationSeconds: 5.4,
      aspectRatio: "16:9",
      resolution: "720P",
      size: "1280x720",
      audio: false,
      inputImages: [
        { buffer: Buffer.from("first-frame"), mimeType: "image/png" },
        { buffer: Buffer.from("last-frame"), mimeType: "image/png", role: "last_frame" },
        {
          buffer: Buffer.from("style-reference"),
          mimeType: "image/webp",
          role: "reference_image",
        },
      ],
      providerOptions: {
        callback_url: "https://example.com/openrouter-video-hook",
        seed: 42,
      },
      timeoutMs: 120_000,
      cfg: customConfig(requestOverrides, LEGACY_BASE),
    });

    const postParams = requirePostJsonParams();
    expect(postParams.url).toBe(`${LEGACY_BASE}/videos`);
    expect(postParams.allowPrivateNetwork).toBe(false);
    expect(postParams.body).toEqual({
      model: "google/veo-3.1",
      prompt: "A chrome sphere glides across a quiet moonlit beach",
      duration: 6,
      resolution: "720p",
      aspect_ratio: "16:9",
      size: "1280x720",
      generate_audio: false,
      frame_images: [
        { ...imagePart("first-frame"), frame_type: "first_frame" },
        { ...imagePart("last-frame"), frame_type: "last_frame" },
      ],
      input_references: [imagePart("style-reference", "image/webp")],
      callback_url: "https://example.com/openrouter-video-hook",
      seed: 42,
    });
    expectFetchUrl(0, `${LEGACY_BASE}/videos/job-123`, "status");
    expect(requireFetchCallHeaders(0).get("authorization")).toBe("Bearer openrouter-key");
    expectFetchUrl(1, `${LEGACY_BASE}/videos/job-123`, "status");
    for (let index = 2; index < 6; index += 1) {
      expectFetchUrl(index, `${LEGACY_BASE}/videos/job-123`, "status");
    }
    expectFetchUrl(6, `${LEGACY_BASE}/videos/job-123/content?index=0`, "download");
    expect(requireFetchCallHeaders(6).get("authorization")).toBe("Bearer openrouter-key");
    expect(waitMock).toHaveBeenCalledTimes(5);
    expect(result.videos[0]?.buffer).toBeInstanceOf(Buffer);
    expect(result.videos[0]).toMatchObject({
      buffer: Buffer.from("mp4-bytes"),
      mimeType: "video/mp4",
    });
    expect(result.metadata).toEqual({
      jobId: "job-123",
      status: "completed",
      generationId: "gen-123",
      usage: { cost: 0.25, is_byok: false },
    });
  });

  it("withholds absolute video URLs downloaded with OpenRouter auth", async () => {
    mockDownload(completedVideoJob(`${CUSTOM_BASE}/videos/job-123/content`));
    const cfg = { ...customConfig(), agents: { defaults: { mediaMaxMb: 0.000001 } } };
    await expect(generateVideo({ cfg })).rejects.toThrow("exceeds 1 bytes");
    expect(requireFetchCallHeaders(0).has("authorization")).toBe(true);
  });

  it("returns unsigned URL-only videos when downloads exceed the configured media cap", async () => {
    mockDownload(completedVideoJob("  https://cdn.openrouter.test/video.mp4  "), {
      contentType: "video/mp4",
      bytes: "too-large",
    });

    const result = await generateVideo({
      cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } } as never,
    });

    expect(result.videos).toEqual([
      {
        url: "https://cdn.openrouter.test/video.mp4",
        mimeType: "video/mp4",
        fileName: "video-1.mp4",
      },
    ]);
  });

  it.each([
    ["array", () => Response.json([])],
    ["HTML", () => new Response("<html></html>", { headers: { "content-type": "text/html" } })],
    [
      "URL object",
      () =>
        Response.json({
          ...completedVideoJob(),
          unsigned_urls: { 0: "/api/v1/videos/job-123/content?index=0" },
        }),
    ],
  ])("rejects malformed submit response: %s", async (_name, response) => {
    postMock.mockResolvedValue(released(response()));

    await expect(generateVideo()).rejects.toThrow("OpenRouter video generation response malformed");
  });

  it("bounds oversized successful OpenRouter submit responses", async () => {
    const oversized = releasedOversizedJsonStream();
    postMock.mockResolvedValue(oversized);

    await expect(generateVideo()).rejects.toThrow(
      "OpenRouter video generation: JSON response exceeds 16777216 bytes",
    );
    expect(oversized.wasCanceled()).toBe(true);
  });

  it.each([undefined, " ", 42])(
    "polls a missing normalized submission status %s",
    async (status) => {
      postMock.mockResolvedValue(releasedJson({ ...pendingVideoJob(), status }));
      fetchMock
        .mockResolvedValueOnce(releasedJson(completedVideoJob()))
        .mockResolvedValueOnce(releasedVideo());

      const result = await generateVideo();

      expectFetchUrl(0, "https://openrouter.ai/api/v1/videos/job-123", "status");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.metadata).toEqual({ jobId: "job-123", status: "completed" });
      expect(waitMock).not.toHaveBeenCalled();
    },
  );

  it.each<["poll" | "submission", unknown, string | undefined, string]>([
    ["poll", "nearly_done", undefined, "OpenRouter video generation response malformed"],
    ["poll", "failed", "  ", "OpenRouter video generation failed"],
    ["poll", undefined, undefined, "OpenRouter video generation response malformed"],
    ["poll", " ", undefined, "OpenRouter video generation response malformed"],
    ["poll", 42, undefined, "OpenRouter video generation response malformed"],
    ["poll", "COMPLETED", undefined, "OpenRouter video generation response malformed"],
    ["submission", "nearly_done", undefined, "OpenRouter video generation response malformed"],
    ["submission", "failed", "  synthetic failure  ", "synthetic failure"],
    ["submission", "cancelled", undefined, "OpenRouter video generation cancelled"],
    ["poll", "expired", "  synthetic expiry  ", "synthetic expiry"],
    ["submission", "expired", " ", "OpenRouter video generation expired"],
  ])("rejects %s status %s without waiting for timeout", async (phase, status, error, expected) => {
    postMock.mockResolvedValue(
      releasedJson({
        ...pendingVideoJob(),
        ...(phase === "submission" ? { status, error } : { status: "pending" }),
      }),
    );
    if (phase === "poll") {
      fetchMock.mockResolvedValueOnce(releasedJson({ id: "job-123", status, error }));
    }

    await expect(generateVideo()).rejects.toThrow(expected);
    expect(waitMock).not.toHaveBeenCalled();
    if (phase === "submission") {
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it.each<[string, Response | Error]>([
    ["HTTP 408", new Response("", { status: 408 })],
    ["HTTP 429", new Response("", { status: 429 })],
    ["HTTP 502", new Response("<html></html>", { status: 502 })],
    ["HTTP 500", new Response("<html></html>", { status: 500 })],
    ["an HTML page", new Response("<html></html>")],
    [
      "a body cut short",
      new Response(
        new ReadableStream({ start: (stream) => stream.error(new TypeError("terminated")) }),
      ),
    ],
    [
      "a dropped connection",
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      }),
    ],
    ["a timeout", new DOMException("request timed out", "TimeoutError")],
  ])("collects the submitted video when one status read ends in %s", async (_name, failure) => {
    postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
    if (failure instanceof Error) {
      fetchMock.mockRejectedValueOnce(failure);
    } else {
      fetchMock.mockResolvedValueOnce(released(failure));
    }
    fetchMock
      .mockResolvedValueOnce(releasedJson(completedVideoJob()))
      .mockResolvedValueOnce(releasedVideo());

    const result = await generateVideo();

    expect(result.videos[0]?.buffer).toEqual(Buffer.from("mp4-bytes"));
    expectFetchUrl(0, "https://openrouter.ai/api/v1/videos/job-123", "status");
    expectFetchUrl(1, "https://openrouter.ai/api/v1/videos/job-123", "status");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(postMock).toHaveBeenCalledOnce();
    expect(waitMock).toHaveBeenCalledOnce();
  });

  it.each<[number, string, (() => BodyInit) | undefined, string?]>([
    [400, "", undefined],
    [401, "", undefined],
    [403, "", undefined],
    [404, " with a message", () => '{"error":{"message":"no such job"}}', ": no such job"],
    [401, " whose body times out", bodyCutByTimeout],
  ])(
    "names the job and stops when a status read ends in HTTP %s%s",
    async (status, _name, body, details = "") => {
      postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
      const headers = { "x-request-id": "req-9" };
      fetchMock
        .mockResolvedValueOnce(released(new Response(body?.(), { status, headers })))
        .mockRejectedValue(new Error("asked again"));

      await expect(generateVideo()).rejects.toThrow(
        `OpenRouter video status request failed for job job-123 (HTTP ${status})${details} [request_id=req-9]`,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(waitMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a blocked address", new SsrFBlockedError("Blocked hostname")],
    [
      "an expired certificate",
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
      }),
    ],
  ])("stops when a status read ends in %s", async (_name, failure) => {
    postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
    fetchMock.mockRejectedValueOnce(failure).mockRejectedValue(new Error("asked again"));

    await expect(generateVideo()).rejects.toBe(failure);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(waitMock).not.toHaveBeenCalled();
  });

  it("stops when a status response is oversized", async () => {
    postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
    const oversized = releasedOversizedJsonStream();
    fetchMock.mockResolvedValueOnce(oversized).mockRejectedValue(new Error("asked again"));

    await expect(generateVideo()).rejects.toThrow(
      "OpenRouter video generation: JSON response exceeds 16777216 bytes",
    );
    expect(oversized.wasCanceled()).toBe(true);
    expect(oversized.release).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(waitMock).not.toHaveBeenCalled();
  });

  it.each<[string, string, number, (() => BodyInit) | undefined]>([
    ["30", "", 30_000, undefined],
    ["30", " with a body that times out", 30_000, bodyCutByTimeout],
    ["1", "", 5_000, undefined],
  ])(
    "waits once for Retry-After: %s%s, at least the interval",
    async (after, _name, waitMs, body) => {
      const limited = released(
        new Response(body?.(), { status: 429, headers: { "retry-after": after } }),
      );
      postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
      fetchMock
        .mockResolvedValueOnce(limited)
        .mockResolvedValueOnce(releasedJson(pendingVideoJob()))
        .mockResolvedValueOnce(releasedJson(completedVideoJob()))
        .mockResolvedValueOnce(releasedVideo());

      await generateVideo();

      expect(waitMock.mock.calls.map(([params]) => params.pollIntervalMs)).toEqual([waitMs, 5_000]);
      expect(limited.response.bodyUsed).toBe(false);
      expect(limited.release).toHaveBeenCalledOnce();
    },
  );

  it.each<[string, number, string, () => Promise<ReturnType<typeof released>>, number?]>([
    [
      "HTTP 502",
      3,
      "OpenRouter video status request failed for job job-123 (HTTP 502) [request_id=req-9]",
      async () => released(new Response("", { status: 502, headers: { "x-request-id": "req-9" } })),
    ],
    [
      "an HTML page",
      3,
      "OpenRouter video generation: malformed JSON response",
      async () => released(new Response("<html></html>")),
    ],
    [
      "a request that uses up the time",
      1,
      "request timed out",
      async () => {
        const timeoutMs = Number(fetchMock.mock.lastCall?.[2]);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        });
        throw new DOMException("request timed out", "TimeoutError");
      },
    ],
    [
      "HTTP 502 and a wait that ends late",
      1,
      "OpenRouter video status request failed for job job-123 (HTTP 502)",
      async () => released(new Response("", { status: 502 })),
      60_000,
    ],
  ])(
    "names the job and the last failure once the time is up after %s",
    async (_name, reads, reason, read, waitLateMs) => {
      fetchMock.mockImplementation(read);

      expect(await endOfFailedJob(waitLateMs)).toEqual({
        afterMs: 12_000,
        error: expect.objectContaining({
          message: "OpenRouter video generation job job-123 timed out after 12000ms",
          cause: expect.objectContaining({ message: reason }),
        }),
      });
      expect(fetchMock).toHaveBeenCalledTimes(reads);
      expect(postMock).toHaveBeenCalledOnce();
    },
  );

  it("asks no more once the last wait is over, even when its timer ends early", async () => {
    postMock.mockResolvedValue(releasedJson(pendingVideoJob()));
    fetchMock
      .mockResolvedValueOnce(released(new Response("", { status: 502 })))
      .mockRejectedValue(new Error("asked again"));

    await expect(generateVideo({ timeoutMs: 4_000 })).rejects.toThrow(
      "OpenRouter video generation job job-123 timed out after",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    [3600, 0, 12],
    [12, 0, 12],
    [3, 2, 2],
  ])(
    "says why it stops when Retry-After: %s outlasts the job after %s checks",
    async (retryAfter, pendingReads, secondsLeft) => {
      for (let read = 0; read < pendingReads; read += 1) {
        fetchMock.mockResolvedValueOnce(releasedJson(pendingVideoJob()));
      }
      fetchMock.mockResolvedValueOnce(
        released(
          new Response("", {
            status: 429,
            headers: { "retry-after": String(retryAfter), "x-request-id": "req-9" },
          }),
        ),
      );

      expect(await endOfFailedJob()).toEqual({
        afterMs: pendingReads * 5_000,
        error: expect.objectContaining({
          message: `Stopped checking OpenRouter video generation job job-123: OpenRouter asked to wait ${retryAfter}s before the next check, but checking ends in ${secondsLeft}s. The job may still finish; look it up at OpenRouter by its ID.`,
          cause: expect.objectContaining({
            message:
              "OpenRouter video status request failed for job job-123 (HTTP 429) [request_id=req-9]",
          }),
        }),
      });
      expect(fetchMock).toHaveBeenCalledTimes(pendingReads + 1);
    },
  );

  it("does not forward auth headers to cross-origin polling URLs", async () => {
    postMock.mockResolvedValue(
      releasedJson({
        id: "job-123",
        polling_url: "https://polling.example.test/videos/job-123",
        status: "pending",
      }),
    );
    fetchMock
      .mockResolvedValueOnce(
        releasedJson({
          id: "job-123",
          status: "completed",
          unsigned_urls: ["https://cdn.openrouter.test/video.mp4"],
        }),
      )
      .mockResolvedValueOnce(releasedVideo());

    await generateVideo();

    expectFetchUrl(0, "https://polling.example.test/videos/job-123", "status");
    expect(requireFetchCallHeaders(0).get("authorization")).toBeNull();
    expectFetchUrl(1, "https://cdn.openrouter.test/video.mp4", "download");
    expect(requireFetchCallHeaders(1).get("authorization")).toBeNull();
  });

  it("falls back to the documented content endpoint when a completed job has no output URL", async () => {
    mockDownload(
      {
        id: "job-123",
        status: "completed",
        polling_url: "https://openrouter.ai/api/v1/videos/job-123",
        error: "ignored completed failure",
      },
      { contentType: "video/webm", bytes: "webm-bytes" },
    );

    const result = await generateVideo();

    expectFetchUrl(0, "https://openrouter.ai/api/v1/videos/job-123/content?index=0", "download");
    expect(result.videos[0]?.buffer).toBeInstanceOf(Buffer);
    expect(result.videos[0]).toMatchObject({
      buffer: Buffer.from("webm-bytes"),
      fileName: "video-1.webm",
    });
  });

  it.each([
    ["JSON error", "application/json", '{"error":"denied"}'],
    ["problem JSON", "application/problem+json", '{"title":"denied"}'],
    ["HTML", "text/html; charset=utf-8", "<html>sign in</html>"],
    ["empty video", "video/mp4", ""],
  ])(
    "rejects a successful %s response as a downloaded OpenRouter video",
    async (_name, contentType, bytes) => {
      const download = mockDownload(completedVideoJob("https://cdn.openrouter.test/video.mp4"), {
        contentType,
        bytes,
      });

      await expect(generateVideo()).rejects.toThrow(
        "OpenRouter generated video download: malformed video response",
      );

      expect(download.release).toHaveBeenCalledTimes(1);
    },
  );
});
