import assert from "node:assert/strict";
import { resolveProviderHttpRequestConfigWithOriginTrust } from "openclaw/plugin-sdk/provider-http";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  oversizedJsonResponse,
  requireFirstPostJsonRequest,
  streamedJsonResponse,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import { expectExplicitVideoGenerationCapabilities } from "openclaw/plugin-sdk/provider-test-contracts";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

const {
  postJsonRequestMock: post,
  postMultipartRequestMock: upload,
  fetchWithTimeoutMock: poll,
} = getProviderHttpMocks();
const baseUrl = "https://app-api.pixverse.ai/openapi/v2";
const videoUrl = "https://media.pixverse.ai/out.mp4";
const textEndpoint = "/video/text/generate";
const taskMetadata = { endpoint: textEndpoint, videoId: 123, status: 1, size: undefined };
let buildPixVerseVideoGenerationProvider: typeof import("./video-generation-provider.js").buildPixVerseVideoGenerationProvider;
beforeAll(async () => {
  ({ buildPixVerseVideoGenerationProvider } = await import("./video-generation-provider.js"));
});
installProviderHttpMockCleanup();

function generateVideo(overrides: Partial<VideoGenerationRequest> = {}) {
  return buildPixVerseVideoGenerationProvider().generateVideo({
    provider: "pixverse",
    model: "pixverse/v6",
    prompt: "a tiny lobster DJ under neon lights",
    cfg: {},
    ...overrides,
  });
}
function successfulResponse(Resp: unknown) {
  return streamedJsonResponse({ ErrCode: 0, ErrMsg: "success", Resp });
}
type Request<Body> = { url?: string; body?: Body; headers?: Headers };
function request<Body = Record<string, unknown>>(mock = post): Request<Body> {
  return requireFirstPostJsonRequest(mock, "PixVerse request") as Request<Body>;
}
function pollHeaders(index: number): Headers | undefined {
  return (poll.mock.calls[index]?.[1] as { headers?: Headers } | undefined)?.headers;
}
function releasedResponse(response: Response) {
  return { response, release: vi.fn(async () => {}) };
}
function mockTask(result: Record<string, unknown> = {}, videoId = 123) {
  const submitted = releasedResponse(successfulResponse({ video_id: videoId }));
  post.mockResolvedValue(submitted);
  poll.mockResolvedValueOnce(
    successfulResponse({ id: videoId, status: 1, url: videoUrl, ...result }),
  );
  return submitted.release;
}

describe("pixverse video generation provider", () => {
  it("rejects a duration that rounds to zero before submission", async () => {
    await expect(generateVideo({ durationSeconds: 0.4 })).rejects.toThrow(
      "durationSeconds must be a positive duration",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("declares explicit mode capabilities", () => {
    expectExplicitVideoGenerationCapabilities(buildPixVerseVideoGenerationProvider());
  });

  function mockTenantConfig() {
    getProviderHttpMocks().resolveProviderHttpRequestConfigMock.mockImplementationOnce((params) => {
      const result = resolveProviderHttpRequestConfigWithOriginTrust(params);
      return { ...result, dispatcherPolicy: result.dispatcherPolicy };
    });
    const pixverse = { baseUrl, models: [], headers: { "X-Tenant": "studio" } };
    return { models: { providers: { pixverse } } };
  }

  it("declares audio unsupported only for template requests", async () => {
    const provider = buildPixVerseVideoGenerationProvider();
    const resolve = (providerOptions?: Record<string, unknown>) =>
      provider.resolveModelCapabilities?.({
        provider: "pixverse",
        model: "v6",
        cfg: {},
        providerOptions,
      });
    const templateCapabilities = {
      generate: { supportsAudio: false },
      imageToVideo: { enabled: true, supportsAudio: false },
    };
    expect(await resolve({ templateId: 302325299692608 })).toEqual(templateCapabilities);
    expect(await resolve({ template_id: 302325299692608 })).toEqual(templateCapabilities);
    expect(await resolve({ templateId: 0 })).toBeUndefined();
    expect(await resolve({ seed: 7 })).toBeUndefined();
    expect(await resolve()).toBeUndefined();
  });

  it("redacts the configured tenant from a rejected submission", async () => {
    post.mockResolvedValueOnce(
      releasedResponse(new Response("bad tenant studio", { status: 400 })),
    );
    await expect(generateVideo({ cfg: mockTenantConfig() })).rejects.toThrow(
      "PixVerse video generation failed (HTTP 400): bad tenant ***",
    );
  });

  it.each([
    { timeoutMs: 7_000 },
    { cfg: { timeouts: { "plugin.pixverse.video-generation": 7_000 } } },
    { timeoutMs: 7_000, cfg: { timeouts: { "plugin.pixverse.video-generation": 500_000 } } },
  ])("names the submitted task when generation times out (%j)", async (options) => {
    let monotonicMs = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
    onTestFinished(() => clock.mockRestore());
    post.mockResolvedValueOnce(releasedResponse(successfulResponse({ video_id: 123 })));
    poll.mockImplementationOnce(async () => {
      monotonicMs = 7_000;
      return successfulResponse({ id: 123, status: 5 });
    });

    await expect(generateVideo(options)).rejects.toThrow(
      "PixVerse video generation task 123 timed out after 7000ms",
    );
  });

  it.each(["direct", "registered", "configured"] as const)(
    "preserves the %s poll window after five minutes",
    async (route) => {
      const { generateVideo: dispatch } =
        await import("openclaw/plugin-sdk/video-generation-runtime");
      const provider = buildPixVerseVideoGenerationProvider();
      vi.useFakeTimers({ now: 0 });
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      try {
        post.mockResolvedValue(releasedResponse(successfulResponse({ video_id: 123 })));
        poll.mockImplementation(async () =>
          successfulResponse(
            Date.now() >= 310000 ? { id: 123, status: 1, url: videoUrl } : { id: 123, status: 5 },
          ),
        );
        const params = {
          prompt: "a lighthouse",
          cfg: { agents: { defaults: { mediaModels: { video: { primary: "pixverse/v6" } } } } },
        };
        const operation =
          route === "registered"
            ? dispatch(params, {
                getProvider: () => provider,
                listProviders: () => [provider],
                getProviderEnvVars: () => [],
              })
            : generateVideo(
                route === "direct"
                  ? {}
                  : { cfg: { timeouts: { "plugin.pixverse.video-generation": 300000 } } },
              );
        const result = operation.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(311000);
        if (route === "direct") {
          expect(await result).toMatchObject({ videos: [{ url: videoUrl }] });
        } else {
          expect(await result).toMatchObject({
            message: expect.stringContaining(
              "PixVerse video generation task 123 timed out after 300000ms",
            ),
          });
        }
        expect(post).toHaveBeenCalledOnce();
        expect(poll).toHaveBeenCalledTimes(route === "direct" ? 63 : 60);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );
  it.each([503, 401, "connection"] as const)(
    "keeps the submitted task ID and error details after %s poll failures",
    async (failure) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      post.mockResolvedValueOnce(releasedResponse(successfulResponse({ video_id: 123 })));
      const connectionError = new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
      poll.mockImplementation(async () => {
        if (failure !== "connection") {
          return new Response("bad tenant studio", { status: failure });
        }
        throw connectionError;
      });

      const result = generateVideo({ cfg: mockTenantConfig() }).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await result;
      expect(error).toMatchObject({
        message:
          failure === "connection"
            ? "PixVerse video generation task 123: fetch failed"
            : `PixVerse video generation task 123: PixVerse video status request failed (HTTP ${failure}): bad tenant ***`,
      });
      if (failure === "connection") {
        expect(error).toBe(connectionError);
      } else {
        expect(error).toMatchObject({ status: failure });
      }
      expect(post).toHaveBeenCalledOnce();
      expect(poll).toHaveBeenCalledTimes(failure === 401 ? 1 : 2);
    },
  );

  it("submits text-to-video, releases before polling, and returns the output URL", async () => {
    const release = mockTask({ seed: 42, outputWidth: 960, outputHeight: 540 });
    const result = await generateVideo({
      cfg: mockTenantConfig(),
      durationSeconds: 4,
      aspectRatio: "21:9",
      resolution: "720P",
      audio: true,
      providerOptions: { seed: 42, negativePrompt: "blur", cameraMovement: "zoom_in" },
    });
    const created = request();
    expect(created.url).toBe(`${baseUrl}${textEndpoint}`);
    expect(created.body).toEqual({
      duration: 4,
      model: "v6",
      prompt: "a tiny lobster DJ under neon lights",
      quality: "720p",
      aspect_ratio: "21:9",
      negative_prompt: "blur",
      camera_movement: "zoom_in",
      seed: 42,
      generate_audio_switch: true,
    });
    expect(created.headers?.get("X-Tenant")).toBe("studio");
    expect(pollHeaders(0)?.get("X-Tenant")).toBe("studio");
    expect(created.headers?.get("API-KEY")).toBe("provider-key");
    expect(created.headers?.get("Ai-trace-id")).toMatch(/^[0-9a-f-]{36}$/u);
    expect(post).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    const [releasedAt] = release.mock.invocationCallOrder;
    const [polledAt] = poll.mock.invocationCallOrder;
    assert(releasedAt !== undefined && polledAt !== undefined);
    expect(releasedAt).toBeLessThan(polledAt);
    expect(poll.mock.calls[0]?.[0]).toBe(`${baseUrl}/video/result/123`);
    expect(result).toEqual({
      videos: [
        {
          url: videoUrl,
          mimeType: "video/mp4",
          fileName: "video-1.mp4",
          metadata: { sourceUrl: videoUrl, outputWidth: 960, outputHeight: 540 },
        },
      ],
      model: "v6",
      metadata: { ...taskMetadata, seed: 42 },
    });
  });

  it.each([
    [{ providerOptions: { seed: 1.5 } }, {}],
    [{}, { seed: 1.5 }],
  ] as const)("drops malformed request %j / response %j seeds", async (input, response) => {
    mockTask(response);
    const result = await generateVideo(input);
    expect(request().body).not.toHaveProperty("seed");
    expect(result.metadata).toEqual({ ...taskMetadata, seed: undefined });
  });

  it.each([
    [{ ErrCode: 0, Resp: { video_id: 123.5 } }, "response missing video_id"],
    [
      { ErrCode: 400017, ErrMsg: "Invalid parameter provider-key" },
      "failed: Invalid parameter ***",
    ],
  ] as const)("rejects invalid create response %j before polling", async (payload, message) => {
    post.mockResolvedValue(releasedResponse(streamedJsonResponse(payload)));
    await expect(generateVideo()).rejects.toThrow(`PixVerse video generation ${message}`);
    expect(poll).not.toHaveBeenCalled();
  });

  it("bounds oversized create JSON and cancels the stream", async () => {
    const oversized = oversizedJsonResponse();
    post.mockResolvedValue(releasedResponse(oversized.response));
    await expect(generateVideo()).rejects.toThrow(
      "PixVerse video generation failed: JSON response exceeds 16777216 bytes",
    );
    expect(oversized.state.canceled).toBe(true);
    expect(oversized.state.enqueuedBytes).toBeLessThan(64 * 1024 * 1024);
    expect(poll).not.toHaveBeenCalled();
  });

  it.each([
    { remote: true, model: "v6", audio: undefined },
    { remote: false, model: "c1", audio: undefined },
    { remote: false, model: "v6", audio: true },
  ])(
    "uploads image input (remote: $remote, model: $model, audio: $audio) before submission",
    async ({ remote, model, audio }) => {
      upload.mockResolvedValue(releasedResponse(successfulResponse({ img_id: 456 })));
      mockTask();
      const inputImages = remote
        ? [{ url: "https://example.com/input.png" }]
        : [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }];
      await generateVideo(
        remote
          ? { inputImages }
          : {
              model: `pixverse/${model}`,
              audio,
              prompt: "animate the product",
              inputImages,
              durationSeconds: 99,
              providerOptions: { motionMode: "fast", templateId: 302325299692608 },
            },
      );
      expect(upload).toHaveBeenCalledOnce();
      const uploaded = request<FormData>(upload);
      expect(uploaded.url).toBe(`${baseUrl}/image/upload`);
      expect(uploaded.headers?.get("Content-Type")).toBeNull();
      if (remote) {
        expect(uploaded.body?.get("image_url")).toBe("https://example.com/input.png");
        expect(request().body?.img_id).toBe(456);
      } else {
        expect(uploaded.body?.get("image")).toBeInstanceOf(File);
        expect(post).toHaveBeenCalledOnce();
        expect(request().url).toBe(`${baseUrl}/video/img/generate`);
        expect(request().body).toEqual({
          duration: 15,
          model,
          prompt: "animate the product",
          quality: "540p",
          img_id: 456,
          motion_mode: "fast",
          template_id: 302325299692608,
        });
      }
    },
  );

  it.each([
    [6, "PixVerse video generation was deleted before completion"],
    [7, "PixVerse video generation failed content moderation"],
    [8, "PixVerse video generation failed"],
    [undefined, "PixVerse video status response missing status"],
  ] as const)("reports PixVerse poll status %s", async (status, message) => {
    mockTask({ status }, 333);
    await expect(generateVideo()).rejects.toThrow(message);
  });

  it.each([
    [undefined, "https://app-api.pixverseai.cn/openapi/v2"],
    ["https://proxy.example/openapi/v2", "https://proxy.example/openapi/v2"],
  ])("resolves CN region with baseUrl %s", async (configuredBaseUrl, expectedBaseUrl) => {
    mockTask();
    await generateVideo({
      cfg: {
        models: { providers: { pixverse: { baseUrl: configuredBaseUrl, region: "cn" } } },
      } as never,
    });
    expect(request().url).toBe(`${expectedBaseUrl}/video/text/generate`);
    expect(poll.mock.calls[0]?.[0]).toBe(`${expectedBaseUrl}/video/result/123`);
  });

  it("uses a fresh trace id for each status poll", async () => {
    vi.useFakeTimers();
    try {
      mockTask({ status: 5 });
      poll.mockResolvedValueOnce(successfulResponse({ id: 123, status: 1, url: videoUrl }));
      const pending = generateVideo();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      const first = pollHeaders(0)?.get("Ai-trace-id");
      const second = pollHeaders(1)?.get("Ai-trace-id");
      expect(first).toMatch(/^[0-9a-f-]{36}$/u);
      expect(second).toMatch(/^[0-9a-f-]{36}$/u);
      expect(second).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});
