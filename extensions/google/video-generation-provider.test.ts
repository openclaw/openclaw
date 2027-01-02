import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import { expectExplicitVideoGenerationCapabilities } from "openclaw/plugin-sdk/provider-test-contracts";
import { mockPinnedHostnameResolution } from "openclaw/plugin-sdk/test-env";
import { oversizedJsonResponse } from "openclaw/plugin-sdk/test-fixtures";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { generateVideo as generateRuntimeVideo } from "openclaw/plugin-sdk/video-generation-runtime";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import googlePlugin from "./index.js";
import { googleVideoGenerationProvider } from "./video-generation-provider.js";

const API_ROOT = "https://generativelanguage.googleapis.com/v1beta";
const VIDEO_URI = `${API_ROOT}/files/omni-video:download?alt=media`;

type GoogleCall = { method: string; url: string; body?: unknown; apiKey: string | null };
type FileReply = string | (() => Response);

function mockGoogleApiKeyAuth(apiKey = "google-key") {
  vi.spyOn(providerAuthRuntime, "resolveApiKeyForProvider").mockResolvedValue({
    apiKey,
    source: "env",
    mode: "api-key",
  });
}

function interactionResponse(outputVideo: Record<string, unknown> | null = { uri: VIDEO_URI }) {
  return Response.json({
    id: "v1_omni",
    object: "interaction",
    status: outputVideo ? "completed" : "failed",
    model: "gemini-omni-1.2-flash",
    steps: outputVideo
      ? [
          {
            type: "model_output",
            content: [{ type: "video", mime_type: "video/mp4", ...outputVideo }],
          },
        ]
      : [],
  });
}

function stubGoogleHttp(
  overrides: {
    create?: (signal: AbortSignal) => Response | Promise<Response>;
    files?: FileReply[];
    download?: () => Response;
  } = {},
): GoogleCall[] {
  const calls: GoogleCall[] = [];
  const files = [...(overrides.files ?? ["ACTIVE"])];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const text = request.method === "POST" ? await request.text() : "";
      const url = new URL(request.url);
      calls.push({
        method: request.method,
        url: request.url,
        ...(text ? { body: JSON.parse(text) as unknown } : {}),
        apiKey: url.searchParams.has("key") ? null : request.headers.get("x-goog-api-key"),
      });
      if (url.pathname.endsWith("/interactions")) {
        return (await overrides.create?.(init?.signal ?? request.signal)) ?? interactionResponse();
      }
      if (url.pathname.endsWith(":download")) {
        return (
          overrides.download?.() ??
          new Response("omni-mp4", { headers: { "content-type": "video/mp4" } })
        );
      }
      const reply = files.shift() ?? "ACTIVE";
      return typeof reply === "string"
        ? Response.json({ name: "files/omni-video", state: reply })
        : reply();
    }),
  );
  return calls;
}

function generateVideo(overrides: Partial<VideoGenerationRequest> = {}) {
  return googleVideoGenerationProvider.generateVideo({
    provider: "google",
    model: "gemini-omni-1.2-flash",
    prompt: "A tiny robot watering a windowsill garden",
    cfg: {},
    ...overrides,
  });
}

describe("google video generation provider", () => {
  let ssrfMock: { mockRestore: () => void } | undefined;

  beforeEach(() => {
    ssrfMock = mockPinnedHostnameResolution();
  });

  afterEach(() => {
    ssrfMock?.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks for a credential that may call the video API", async () => {
    const resolveSpy = vi
      .spyOn(providerAuthRuntime, "resolveApiKeyForProvider")
      .mockRejectedValue(new Error("credential lookup stopped"));
    const calls = stubGoogleHttp();

    await expect(generateVideo()).rejects.toThrow("credential lookup stopped");
    expect(resolveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "google", capability: "video-generation" }),
    );
    expect(calls).toEqual([]);
  });

  it("requires an explicit choice before sending a stored interaction", async () => {
    await expect(generateVideo({ model: " " })).rejects.toThrow("Select Google video explicitly");
  });

  it("only submits stored interactions for configured Omni models and supported roles", async () => {
    const captured = createCapturedPluginRegistration({ id: "google" });
    googlePlugin.register(captured.api);
    const google = captured.videoGenerationProviders.find((provider) => provider.id === "google");
    assert(google);
    const provider = { ...google, isConfiguredAsync: async () => true };
    const deps = {
      getProvider: (id: string | undefined) => (id === provider.id ? provider : undefined),
      listProviders: () => [provider],
      getProviderEnvVars: () => [],
      log: { debug: vi.fn(), warn: vi.fn() },
    };
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp();
    const omni = "google/gemini-omni-1.2-flash";
    const prompt = "Animate the garden";
    const run = (primary: string, role: string, fallbacks: string[] = []) =>
      generateRuntimeVideo(
        {
          cfg: { agents: { defaults: { mediaModels: { video: { primary, fallbacks } } } } },
          prompt,
          inputImages: [{ buffer: Buffer.from("image"), role }],
        },
        deps,
      );

    await expect(generateRuntimeVideo({ cfg: {}, prompt }, deps)).rejects.toThrow(
      "No video-generation model configured",
    );
    await expect(run("other/video", "first_frame")).rejects.toThrow(
      "No video-generation provider registered for other",
    );
    await expect(run(omni, "last_frame")).rejects.toThrow("does not support image role last_frame");
    expect(calls).toEqual([]);

    await expect(run(omni, "first_frame")).resolves.toMatchObject({ provider: "google" });
    await expect(run("other/video", "reference_image", [omni])).resolves.toMatchObject({
      provider: "google",
      attempts: [expect.objectContaining({ provider: "other" })],
    });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  it("lists Omni without making it an automatic fallback", () => {
    const provider = googleVideoGenerationProvider;
    expectExplicitVideoGenerationCapabilities(provider);
    expect(provider.defaultModel).toBeUndefined();
    expect(provider.capabilities.imageToVideo).toMatchObject({
      supportedImageRoles: ["first_frame", "reference_image"],
    });
    expect(provider.models).toEqual(["gemini-omni-1.2-flash"]);
    expect(provider.capabilities.generate).toMatchObject({
      maxDurationSeconds: 15,
      resolutions: ["360P", "720P", "1080P", "4K"],
      supportsAudio: false,
    });
    expect(provider.capabilities.videoToVideo?.enabled).toBe(false);
  });

  it.each<[Partial<VideoGenerationRequest>, Record<string, string>]>([
    [{}, {}],
    [
      { aspectRatio: " 9:16 ", resolution: "360P", durationSeconds: 3 },
      { aspect_ratio: "9:16", resolution: "360p", duration: "3s" },
    ],
    [
      { resolution: "4K", durationSeconds: 20 },
      { resolution: "4k", duration: "15s" },
    ],
    [
      { size: "1920x1080", durationSeconds: 1 },
      { aspect_ratio: "16:9", resolution: "1080p", duration: "3s" },
    ],
    [{ size: "360x640" }, { aspect_ratio: "9:16", resolution: "360p" }],
    [
      { aspectRatio: "4:3", size: "1280x1280" },
      { aspect_ratio: "16:9", resolution: "720p" },
    ],
  ])(
    "generates %j through one Omni interaction and a bounded download",
    async (request, format) => {
      mockGoogleApiKeyAuth();
      const calls = stubGoogleHttp();

      const result = await generateVideo({ ...request, audio: true });

      expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `POST ${API_ROOT}/interactions`,
        `GET ${API_ROOT}/files/omni-video`,
        `GET ${VIDEO_URI}`,
      ]);
      expect(calls[0]?.body).toEqual({
        model: "gemini-omni-1.2-flash",
        input: [{ type: "text", text: "A tiny robot watering a windowsill garden" }],
        response_format: { type: "video", delivery: "uri", ...format },
      });
      expect(calls.every((call) => call.apiKey === "google-key")).toBe(true);
      expect(result).toEqual({
        videos: [
          { buffer: Buffer.from("omni-mp4"), mimeType: "video/mp4", fileName: "video-1.mp4" },
        ],
        model: "gemini-omni-1.2-flash",
        metadata: { interactionId: "v1_omni" },
      });
    },
  );

  it.each([
    [undefined, ["Use this image as the starting frame."]],
    ["first_frame", ["Use this image as the starting frame."]],
    ["reference_image", []],
  ] as const)("sends an image with role %s before the prompt", async (role, binding) => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp();

    await generateVideo({
      model: "google/gemini-omni-1.2-flash",
      inputImages: [{ buffer: Buffer.from([0, 255, 128]), ...(role ? { role } : {}) }],
    });

    expect(calls[0]?.body).toMatchObject({
      model: "gemini-omni-1.2-flash",
      input: [
        { type: "image", data: "AP+A", mime_type: "image/png" },
        ...binding.map((text) => ({ type: "text", text })),
        { type: "text", text: "A tiny robot watering a windowsill garden" },
      ],
    });
  });

  it.each<[string, Partial<VideoGenerationRequest>, string]>([
    [
      "retired Veo model",
      { model: "google/veo-3.1-fast-generate-preview" },
      "Google shut down the Veo preview video models; google/veo-3.1-fast-generate-preview is no longer available. Use google/gemini-omni-1.2-flash instead.",
    ],
    [
      "input video",
      { inputVideos: [{ buffer: Buffer.from("vid") }] },
      "does not support input videos",
    ],
    [
      "two images",
      { inputImages: [{ buffer: Buffer.from("a") }, { buffer: Buffer.from("b") }] },
      "at most one input image",
    ],
    [
      "URL-only image",
      { inputImages: [{ url: "https://example.com/a.png" }] },
      "can't use an image URL. Attach the image or pass a local image file instead.",
    ],
    [
      "last-frame image",
      { inputImages: [{ buffer: Buffer.from("a"), role: "last_frame" }] },
      "does not support the last_frame image role",
    ],
    ["zero duration", { durationSeconds: 0.4 }, "durationSeconds must be a positive duration"],
  ])("rejects a %s before any request", async (_name, request, message) => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp();

    await expect(generateVideo(request)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it("sends a billed create once and redacts the key when Google fails", async () => {
    const credential = "opaque-video-key42";
    mockGoogleApiKeyAuth(credential);
    const calls = stubGoogleHttp({
      create: () =>
        Response.json(
          { error: { code: 503, message: `overloaded for ${credential}` } },
          { status: 503 },
        ),
    });

    const error: unknown = await generateVideo().catch((cause: unknown) => cause);

    assert(error instanceof Error);
    expect(formatErrorMessage(error)).toContain("overloaded");
    expect(formatErrorMessage(error)).not.toContain(credential);
    expect(calls.map(({ method }) => method)).toEqual(["POST"]);
  });

  it.each([
    ["a success without Content-Length", 200, false, "JSON response exceeds 16777216 bytes"],
    ["a success with Content-Length", 200, true, "JSON response exceeds 16777216 bytes"],
    ["an error body", 503, false, "Google video interaction response exceeds 16777216 bytes"],
  ] as const)(
    "rejects an oversized create response from %s before buffering it",
    async (_name, status, withLength, message) => {
      mockGoogleApiKeyAuth();
      const streamed = oversizedJsonResponse({ chunkCount: 64, chunkSize: 1024 * 1024 });
      const calls = stubGoogleHttp({
        create: () =>
          new Response(streamed.response.body, {
            status,
            headers: {
              "content-type": "application/json",
              ...(withLength ? { "content-length": String(64 * 1024 * 1024) } : {}),
            },
          }),
      });

      await expect(generateVideo()).rejects.toThrow(message);
      expect(streamed.getReadCount()).toBeLessThan(64);
      expect(calls).toHaveLength(1);
    },
  );

  it("reports a malformed create response with a stable diagnostic", async () => {
    const credential = "opaque-video-key42";
    mockGoogleApiKeyAuth(credential);
    const calls = stubGoogleHttp({
      create: () =>
        new Response(`not json ${credential}`, { headers: { "content-type": "application/json" } }),
    });

    const error: unknown = await generateVideo().catch((cause: unknown) => cause);

    assert(error instanceof Error);
    expect(formatErrorMessage(error)).toContain(
      "Google video interaction response: malformed JSON response",
    );
    expect(formatErrorMessage(error)).not.toContain(credential);
    expect(calls).toHaveLength(1);
  });

  it("reports a finished interaction without video instead of resubmitting", async () => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({ create: () => interactionResponse(null) });

    await expect(generateVideo()).rejects.toThrow(
      "Google video generation returned no video (status failed)",
    );
    expect(calls).toHaveLength(1);
  });

  it("waits for a processing file to become ACTIVE before downloading", async () => {
    vi.useFakeTimers();
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({ files: ["PROCESSING", "ACTIVE"] });

    const result = generateVideo();
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await result).videos[0]?.buffer).toEqual(Buffer.from("omni-mp4"));
    expect(calls.map(({ url }) => url)).toEqual([
      `${API_ROOT}/interactions`,
      `${API_ROOT}/files/omni-video`,
      `${API_ROOT}/files/omni-video`,
      VIDEO_URI,
    ]);
  });

  it.each<[string, FileReply, string]>([
    [
      "FAILED with details",
      () =>
        Response.json({
          state: "FAILED",
          error: { code: 13, message: "render failed for opaque-video-key42" },
        }),
      "Google generated video file failed processing: 13 render failed for",
    ],
    [
      "an unknown state",
      "STATE_UNSPECIFIED",
      "Google generated video file has state STATE_UNSPECIFIED",
    ],
    [
      "a missing state",
      () => Response.json({ name: "files/omni-video" }),
      "Google generated video file has state undefined",
    ],
  ])("stops polling on %s", async (_name, reply, message) => {
    mockGoogleApiKeyAuth("opaque-video-key42");
    const calls = stubGoogleHttp({ files: [reply] });

    const error: unknown = await generateVideo().catch((cause: unknown) => cause);

    assert(error instanceof Error);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain("opaque-video-key42");
    expect(calls).toHaveLength(2);
  });

  it.each<[string, FileReply[]]>([
    ["PROCESSING replies", []],
    [
      "a retried 503 first",
      [() => new Response("", { status: 503, statusText: "Service Unavailable" })],
    ],
  ])("caps file-state polling at 120 requests with %s", async (_name, first) => {
    vi.useFakeTimers();
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({
      files: [...first, ...Array.from({ length: 200 }, () => "PROCESSING")],
    });

    const rejection = expect(generateVideo()).rejects.toThrow(
      "Google video generation did not finish in time",
    );
    await vi.advanceTimersByTimeAsync(121 * 5_000);
    await rejection;

    expect(calls.filter(({ url }) => url === `${API_ROOT}/files/omni-video`)).toHaveLength(120);
  });

  it("retries a transient file-state failure", async () => {
    vi.useFakeTimers();
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({
      files: [() => new Response("", { status: 503, statusText: "Service Unavailable" }), "ACTIVE"],
    });

    const result = generateVideo();
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await result).videos[0]?.buffer).toEqual(Buffer.from("omni-mp4"));
    expect(calls.map(({ url }) => url)).toEqual([
      `${API_ROOT}/interactions`,
      `${API_ROOT}/files/omni-video`,
      `${API_ROOT}/files/omni-video`,
      VIDEO_URI,
    ]);
  });

  it("bounds file-state JSON instead of buffering the whole response", async () => {
    mockGoogleApiKeyAuth();
    const streamed = oversizedJsonResponse({ chunkCount: 64, chunkSize: 1024 * 1024 });
    stubGoogleHttp({ files: [() => streamed.response] });

    await expect(generateVideo()).rejects.toThrow(
      "Google video operation response: JSON response exceeds 16777216 bytes",
    );
    expect(streamed.getReadCount()).toBeLessThan(64);
    expect(streamed.wasCanceled()).toBe(true);
  });

  it("reports malformed file-state JSON without echoing the body", async () => {
    const credential = "opaque-video-key42";
    mockGoogleApiKeyAuth(credential);
    stubGoogleHttp({ files: [() => new Response(credential)] });

    const error: unknown = await generateVideo().catch((cause: unknown) => cause);

    assert(error instanceof Error);
    expect(error.message).toBe("Google video operation response: malformed JSON response");
    expect(formatErrorMessage(error)).not.toContain(credential);
  });

  it("cancels failed download bodies, retries once, and redacts the key", async () => {
    vi.useFakeTimers();
    const credential = "opaque-video-key42";
    mockGoogleApiKeyAuth(credential);
    const canceled: number[] = [];
    const calls = stubGoogleHttp({
      download: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new Uint8Array([1])),
            cancel: () => {
              canceled.push(canceled.length);
            },
          }),
          { status: 503, statusText: `Service Unavailable ${credential}` },
        ),
    });

    const rejection = generateVideo().catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await rejection;

    assert(error instanceof Error);
    expect(error.message).toContain("Failed to download Google generated video: 503");
    expect(error.message).not.toContain(credential);
    expect(calls.filter(({ url }) => url === VIDEO_URI)).toHaveLength(2);
    expect(canceled).toHaveLength(2);
  });

  it.each([
    [
      "exceeds the media cap",
      () => new Response("too-large", { headers: { "content-type": "video/mp4" } }),
      "exceeds 1 bytes",
    ],
    [
      "is not a video",
      () => Response.json({ error: "denied" }),
      "Google generated video download: malformed video response",
    ],
  ])("rejects a download that %s", async (_name, download, message) => {
    mockGoogleApiKeyAuth();
    stubGoogleHttp({ download });

    await expect(
      generateVideo({ cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } } }),
    ).rejects.toThrow(message);
  });

  it.each([
    ["inline bytes", "b21uaQ==", { buffer: Buffer.from("omni") }],
    ["malformed base64", "ZE==", "malformed base64 video data"],
    ["oversized bytes", "b21uaS1tcDQ=", "exceeds 4 bytes"],
  ])("handles %s returned instead of a URI", async (_name, data, expected) => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({ create: () => interactionResponse({ data }) });
    const result = generateVideo({
      cfg: { agents: { defaults: { mediaMaxMb: 4 / (1024 * 1024) } } },
    });

    if (typeof expected === "string") {
      await expect(result).rejects.toThrow(expected);
    } else {
      expect((await result).videos[0]).toMatchObject(expected);
    }
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a resource URI", `${API_ROOT}/files/omni-video`],
    ["a bare file name", "files/omni-video"],
  ])("downloads %s through the Files API media endpoint", async (_name, uri) => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({ create: () => interactionResponse({ uri }) });

    await generateVideo();

    expect(calls.map(({ url }) => url).slice(1)).toEqual([
      `${API_ROOT}/files/omni-video`,
      VIDEO_URI,
    ]);
  });

  it("refuses a file URI from an unexpected origin", async () => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({
      create: () =>
        interactionResponse({ uri: "https://other.example/v1beta/files/omni-video:download" }),
    });

    await expect(generateVideo()).rejects.toThrow(
      "Google generated video missing bounded download URL",
    );
    expect(calls).toHaveLength(1);
  });

  it("stops at a continuation instead of billing another hop", async () => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({
      create: () =>
        Response.json({
          id: "v1_omni",
          object: "interaction",
          status: "requires_continuation",
          continuation_token: "resume",
          steps: [],
        }),
    });

    await expect(generateVideo()).rejects.toThrow(
      "Google video generation returned no video (status requires_continuation)",
    );
    expect(calls).toHaveLength(1);
  });

  it("bounds the create call by the operation deadline", async () => {
    vi.useFakeTimers();
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp({
      create: (signal) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new Error("create aborted", { cause: signal.reason }));
          if (signal.aborted) {
            abort();
          } else {
            signal.addEventListener("abort", abort, { once: true });
          }
        }),
    });

    const rejection = expect(generateVideo({ timeoutMs: 1_000 })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;

    expect(calls).toHaveLength(1);
  });

  it.each([
    ["https://generativelanguage.googleapis.com", API_ROOT],
    ["https://proxy.example.com/v1alpha", "https://proxy.example.com/v1alpha"],
    ["https://proxy.example.com/google", "https://proxy.example.com/google/v1beta"],
  ])("routes every request for base URL %s under %s", async (baseUrl, root) => {
    mockGoogleApiKeyAuth();
    const calls = stubGoogleHttp();

    await generateVideo({ cfg: { models: { providers: { google: { baseUrl, models: [] } } } } });

    expect(calls.map(({ url }) => url)).toEqual([
      `${root}/interactions`,
      `${root}/files/omni-video`,
      `${root}/files/omni-video:download?alt=media`,
    ]);
    expect(calls.every((call) => call.apiKey === "google-key")).toBe(true);
  });
});
