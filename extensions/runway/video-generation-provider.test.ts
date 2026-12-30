import {
  capturePluginRegistration,
  createRuntimeEnv,
  requireRegisteredProvider,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  requireFirstPostJsonRecordRequest,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { generateVideo as generateVideoRuntime } from "openclaw/plugin-sdk/video-generation-runtime";
import { afterEach, assert, expect, it, vi } from "vitest";
import { testVideoGenerationDeadlines } from "../test-support/video-generation-deadline.test-support.js";
import plugin from "./index.js";

const {
  postJsonRequestMock,
  fetchWithTimeoutMock,
  pollProviderOperationJsonMock,
  resolveProviderHttpRequestConfigMock,
} = getProviderHttpMocks();
const prompt = "a tiny lobster DJ under neon lights";
const defaults = { provider: "runway", model: "gen4.5", prompt };
const outputUrl = "https://example.com/out.mp4";
type Request = Partial<VideoGenerationRequest>;
const captured = capturePluginRegistration(plugin);
const provider = requireRegisteredProvider(captured.videoGenerationProviders, "runway");

installProviderHttpMockCleanup();
afterEach(clearRuntimeConfigSnapshot);

function generateVideo(request: Request = {}) {
  return provider.generateVideo({ ...defaults, cfg: {}, ...request });
}

function mockSubmission(reply = Response.json({ id: "task-1" })) {
  const release = vi.fn(async () => {});
  postJsonRequestMock.mockResolvedValueOnce({ response: reply, release });
  return release;
}

function mockTaskResponse(payload: unknown, pendingStatuses: string[] = []) {
  const release = mockSubmission(
    Response.json({ id: "task-1", status: "FAILED", failure: "ignored submit status" }),
  );
  for (const status of pendingStatuses) {
    fetchWithTimeoutMock.mockResolvedValueOnce(Response.json({ status }));
  }
  fetchWithTimeoutMock.mockResolvedValueOnce(Response.json(payload));
  return release;
}

const response = (body: string, mimeType = "video/mp4") =>
  new Response(body, { headers: { "content-type": mimeType } });

function mockSuccessfulTask(
  pendingStatuses: string[] = [],
  video = response("mp4-bytes", "video/webm"),
) {
  const release = mockTaskResponse(
    { status: " SUCCEEDED ", output: [outputUrl], failure: "ignored success failure" },
    pendingStatuses,
  );
  fetchWithTimeoutMock.mockResolvedValueOnce(video);
  return release;
}

type ApiKey = string | { source: "file"; provider: string; id: string };
function providerConfig(apiKey: ApiKey): OpenClawConfig {
  return { models: { providers: { runway: { baseUrl: "", models: [], apiKey } } } };
}

it("lists text and image for Gen-4.5, image only for Turbo, and video only for Aleph", () => {
  const catalog = provider.catalogByModel;
  expect(catalog?.["gen4.5"]?.modes).toEqual(["generate", "imageToVideo"]);
  expect(catalog?.["gen4.5"]?.capabilities).not.toHaveProperty("videoToVideo");
  expect(catalog?.gen4_turbo).toEqual({
    modes: ["imageToVideo"],
    capabilities: { imageToVideo: expect.objectContaining({ enabled: true, maxInputImages: 1 }) },
  });
  expect(catalog?.aleph2).toEqual({
    modes: ["videoToVideo"],
    capabilities: { videoToVideo: expect.objectContaining({ enabled: true, maxInputVideos: 1 }) },
  });
});

it.each([
  ["gen4.5", "generate", 10],
  ["gen4.5", "imageToVideo", 10],
  ["gen4_turbo", "imageToVideo", 10],
  ["veo3.1", "generate", 8],
  ["veo3.1", "imageToVideo", 8],
  ["veo3.1_fast", "generate", 8],
  ["veo3.1_fast", "imageToVideo", 8],
  ["veo3", "generate", 8],
  ["veo3", "imageToVideo", 8],
] as const)("submits %s %s at its advertised maximum", async (model, mode, expectedDuration) => {
  const durationSeconds =
    provider.catalogByModel?.[model]?.capabilities?.[mode]?.maxDurationSeconds;
  assert(durationSeconds);
  mockSuccessfulTask();
  await generateVideoRuntime(
    {
      cfg: {},
      prompt,
      modelOverride: `runway/${model}`,
      durationSeconds,
      ...(mode === "imageToVideo"
        ? { inputImages: [{ url: "https://example.com/frame.png" }] }
        : {}),
    },
    { getProvider: () => provider, listProviders: () => [provider], getProviderEnvVars: () => [] },
  );
  expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
    model,
    duration: expectedDuration,
  });
});

it.each([
  ["veo3.1", "imageToVideo", false, false],
  ["veo3.1_fast", "imageToVideo", false, false],
  ["veo3.1", "generate", false, false],
  ["veo3.1_fast", "generate", false, false],
  ["veo3.1", "generate", true, true],
  ["veo3.1_fast", "imageToVideo", undefined, undefined],
  ["veo3", "imageToVideo", false, undefined],
  ["gen4.5", "imageToVideo", false, undefined],
] as const)("submits %s %s with audio %s", async (model, mode, audio, expectedAudio) => {
  mockSuccessfulTask();
  const result = await generateVideoRuntime(
    {
      cfg: {},
      prompt,
      modelOverride: `runway/${model}`,
      durationSeconds: model === "veo3" ? 8 : 4,
      audio,
      ...(mode === "imageToVideo"
        ? { inputImages: [{ url: "https://example.com/frame.png" }] }
        : {}),
    },
    { getProvider: () => provider, listProviders: () => [provider], getProviderEnvVars: () => [] },
  );
  const { body } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway");
  if (expectedAudio === undefined) {
    expect(body).not.toHaveProperty("audio");
  } else {
    expect(body).toMatchObject({ audio: expectedAudio });
  }
  expect(result.ignoredOverrides).toEqual(
    audio !== undefined && expectedAudio === undefined ? [{ key: "audio", value: audio }] : [],
  );
});

it.each([
  ["gen4.5", true, 1],
  ["gen4_turbo", true, 1],
  ["gen4.5", false, 1],
  ["gen4.5", true, 1.2],
  ["gen4.5", true, 2],
] as const)(
  "reports the submitted duration for %s (image: %s, requested: %ss)",
  async (model, image, durationSeconds) => {
    mockSuccessfulTask();
    const result = await generateVideoRuntime(
      {
        cfg: {},
        prompt,
        modelOverride: `runway/${model}`,
        durationSeconds,
        ...(image ? { inputImages: [{ url: "https://example.com/frame.png" }] } : {}),
      },
      { getProvider: () => provider, listProviders: () => [provider] },
    );
    expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
      duration: 2,
    });
    expect(result.normalization?.durationSeconds).toEqual(
      durationSeconds === 2 ? undefined : { requested: durationSeconds, applied: 2 },
    );
    if (durationSeconds !== 2) {
      expect(result.metadata).toMatchObject({
        requestedDurationSeconds: durationSeconds,
        normalizedDurationSeconds: 2,
      });
    }
  },
);

it("reports the requested duration as ignored for Aleph 2 edits", async () => {
  mockSuccessfulTask();
  const result = await generateVideoRuntime(
    {
      cfg: {},
      prompt,
      modelOverride: "runway/aleph2",
      inputVideos: [{ url: "https://example.com/input.mp4" }],
      durationSeconds: 3,
    },
    { getProvider: () => provider, listProviders: () => [provider] },
  );
  expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).not.toHaveProperty(
    "duration",
  );
  expect(result.ignoredOverrides).toEqual([{ key: "durationSeconds", value: 3 }]);
});

it("registers media-only API-key onboarding alongside video generation", async () => {
  expect(captured.modelCatalogProviders).toEqual([]);

  const choice = resolveProviderPluginChoice({
    providers: captured.providers,
    choice: "runway-api-key",
  });
  expect(choice).toMatchObject({
    provider: {
      id: "runway",
      docsPath: "/providers/runway",
      envVars: ["RUNWAYML_API_SECRET", "RUNWAY_API_KEY"],
    },
    method: { id: "api-key", starterModel: undefined },
    wizard: { onboardingScopes: ["image-generation"] },
  });
  assert(choice?.method.validateNonInteractive);

  const resolveApiKey = vi.fn(async () => ({ key: "runway-test-key", source: "flag" as const }));
  const validated = await choice.method.validateNonInteractive({
    authChoice: "runway-api-key",
    config: {},
    baseConfig: {},
    opts: { runwayApiKey: "runway-test-key" },
    runtime: createRuntimeEnv(),
    resolveApiKey,
  });
  expect(validated).toBe(true);
  expect(resolveApiKey).toHaveBeenCalledWith({
    provider: "runway",
    flagValue: "runway-test-key",
    flagName: "--runway-api-key",
    envVar: "RUNWAYML_API_SECRET",
  });
});

it.each<[string, Request, Record<string, unknown>]>([
  [
    "text_to_video",
    { durationSeconds: 4.5, aspectRatio: "16:9" },
    { model: "gen4.5", promptText: prompt, ratio: "1280:720", duration: 5 },
  ],
  [
    "image_to_video",
    {
      model: "gen4_turbo",
      inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
      aspectRatio: "1:1",
      durationSeconds: 6,
    },
    { promptImage: "data:image/png;base64,cG5nLWJ5dGVz", ratio: "960:960", duration: 6 },
  ],
  [
    "video_to_video",
    {
      model: "aleph2",
      inputVideos: [{ url: "https://example.com/input.mp4" }],
      aspectRatio: "1:1",
    },
    { model: "aleph2", videoUri: "https://example.com/input.mp4", targetAspectRatio: "1:1" },
  ],
])("submits %s, polls, and downloads the output", async (endpoint, request, body) => {
  vi.useFakeTimers();
  try {
    mockSuccessfulTask([" PENDING ", " RUNNING ", " THROTTLED "]);
    const pending = generateVideo(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(5);
    const result = await pending;
    expect(postJsonRequestMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: `https://api.dev.runwayml.com/v1/${endpoint}`,
        body: endpoint === "text_to_video" ? body : expect.objectContaining(body),
      }),
    );
    expect(result).toMatchObject({
      videos: [{ fileName: "video-1.webm", buffer: Buffer.from("mp4-bytes") }],
      metadata: { taskId: "task-1", status: "SUCCEEDED", endpoint: `/v1/${endpoint}` },
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["veo3.1", 4],
  ["veo3.1_fast", 4],
  ["veo3", 8],
  ["gen4.5", 5],
  ["gen4_turbo", 5],
] as const)("defaults %s image requests to %i seconds", async (model, duration) => {
  mockSuccessfulTask();
  await generateVideo({
    model,
    inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
  });
  const request = requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway");
  expect(request.body).toMatchObject({ model, duration });
});

it.each([
  ["veo3.1", undefined, 4],
  ["veo3.1", 4, 4],
  ["veo3.1", 6, 6],
  ["veo3.1", 5.9, 6],
  ["veo3.1_fast", 5.9, 6],
  ["veo3.1", 8, 8],
  ["veo3", undefined, 8],
  ["veo3", 8, 8],
  ["veo3", 7.9, 8],
] as const)(
  "submits %s text duration %s as %i seconds",
  async (model, durationSeconds, duration) => {
    mockSuccessfulTask();
    await generateVideo({ model, durationSeconds });
    expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
      model,
      duration,
    });
  },
);

it.each(["veo3.1", "veo3.1_fast", "veo3"])(
  "rejects square image requests for %s before egress",
  async (model) => {
    const inputImages = [{ url: "https://example.com/frame.png" }];
    await expect(generateVideo({ model, inputImages, aspectRatio: "1:1" })).rejects.toThrow(
      "16:9 or 9:16",
    );
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  },
);

it.each([
  ["veo3.1", "imageToVideo", { size: "1080x1920" }, "1080:1920"],
  ["veo3.1_fast", "imageToVideo", { size: "1920x1080" }, "1920:1080"],
  ["veo3.1", "imageToVideo", { aspectRatio: "9:16" }, "720:1280"],
  ["veo3.1", "generate", { size: "1920x1080" }, "1920:1080"],
  ["veo3.1_fast", "generate", { size: "1080x1920" }, "1080:1920"],
  ["gen4.5", "generate", { size: "1920x1080" }, "1280:720"],
] as const)("submits %s %s with %o as %s", async (model, mode, geometry, ratio) => {
  mockSuccessfulTask();
  await generateVideoRuntime(
    {
      cfg: {},
      prompt,
      modelOverride: `runway/${model}`,
      ...geometry,
      ...(mode === "imageToVideo"
        ? { inputImages: [{ url: "https://example.com/frame.png" }] }
        : {}),
    },
    { getProvider: () => provider, listProviders: () => [provider] },
  );
  expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
    ratio,
  });
});

it.each([
  ["veo3", "1920x1080"],
  ["veo3.1", "3840x2160"],
] as const)("reports the portrait size sent for %s %s with 9:16", async (model, size) => {
  mockSuccessfulTask();
  const result = await generateVideoRuntime(
    { cfg: {}, prompt, modelOverride: `runway/${model}`, size, aspectRatio: "9:16" },
    { getProvider: () => provider, listProviders: () => [provider] },
  );
  expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
    ratio: "1080:1920",
  });
  expect(result.normalization?.size).toEqual({ requested: size, applied: "1080x1920" });
});

it.each([3, 5, 7, 9, 4.5])(
  "rejects unsupported Veo duration %s before egress",
  async (durationSeconds) => {
    await expect(generateVideo({ model: "veo3.1", durationSeconds })).rejects.toThrow("4, 6, or 8");
    expect(postJsonRequestMock).not.toHaveBeenCalled();
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  },
);

it.each([4, 6])("rejects %i seconds for legacy veo3 before egress", async (durationSeconds) => {
  await expect(generateVideo({ model: "veo3", durationSeconds })).rejects.toThrow("to be 8");
  expect(postJsonRequestMock).not.toHaveBeenCalled();
  expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
});

it("authenticates video generation with a resolved file SecretRef provider overlay", async () => {
  const sourceConfig = providerConfig({ source: "file", provider: "x", id: "/runway" });
  setRuntimeConfigSnapshot(providerConfig("runway-resolved-test-key"), sourceConfig);
  const providerAuth = await import("openclaw/plugin-sdk/provider-auth-runtime");
  const realAuth = await vi.importActual<typeof providerAuth>(
    "openclaw/plugin-sdk/provider-auth-runtime",
  );
  await vi
    .mocked(providerAuth.resolveApiKeyForProvider)
    .withImplementation(realAuth.resolveApiKeyForProvider, async () => {
      mockSuccessfulTask();
      await generateVideo({ cfg: sourceConfig, authStore: { version: 1, profiles: {} } });

      const { headers } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway");
      assert(headers instanceof Headers);
      expect(headers.get("authorization")).toBe("Bearer runway-resolved-test-key");
    });
});

it("keeps the resolved proxy and private-network route while polling", async () => {
  const dispatcherPolicy = {
    mode: "explicit-proxy" as const,
    proxyUrl: "http://proxy.example:8080",
  };
  resolveProviderHttpRequestConfigMock.mockImplementationOnce((params) => ({
    baseUrl: params.defaultBaseUrl,
    headers: new Headers(omitNullRequestHeaders(params.defaultHeaders)),
    allowPrivateNetwork: true,
    dispatcherPolicy,
  }));
  mockSuccessfulTask();

  await generateVideo();

  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
  expect(fetchWithSsrFGuard).toHaveBeenCalledWith(
    expect.objectContaining({
      url: "https://api.dev.runwayml.com/v1/tasks/task-1",
      dispatcherPolicy,
      policy: expect.objectContaining({ allowPrivateNetwork: true }),
    }),
  );
});

it.each([
  ["non-object", [], "failed: malformed JSON response"],
  ["numeric ID", { id: 42 }, "response missing task id"],
  ["blank ID", { id: " " }, "response missing task id"],
] as const)("rejects a submit response with %s before polling", async (_name, payload, error) => {
  const release = mockSubmission(Response.json(payload));

  await expect(generateVideo()).rejects.toMatchObject({
    message: `Runway video generation ${error}`,
  });
  expect(release).toHaveBeenCalledOnce();
  expect(pollProviderOperationJsonMock).not.toHaveBeenCalled();
});

it("returns the hosted video above the configured media cap", async () => {
  mockSuccessfulTask([], response("too-large"));
  await expect(
    generateVideo({ cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } } }),
  ).resolves.toMatchObject({ videos: [{ url: outputUrl }] });
});

it.each([
  ["stalls", 30_000, "response body stalled for 30000ms"],
  ["disconnects", 0, "terminated"],
  ["times out", 1_000, "timed out after 1000ms"],
] as const)("retains the task ID when the output body %s", async (mode, waitMs, diagnostic) => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const disconnected = new TypeError("terminated", { cause: new Error("other side closed") });
  let sentChunk = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentChunk) {
        controller.enqueue(new TextEncoder().encode("partial-video"));
        sentChunk = true;
      } else if (mode === "disconnects") {
        controller.error(disconnected);
      }
    },
    cancel,
  });
  try {
    mockSuccessfulTask([], new Response(body, { headers: { "content-type": "video/mp4" } }));
    const generated = generateVideo({
      model: "aleph2",
      inputVideos: [{ url: "https://example.com/input.mp4" }],
      timeoutMs: mode === "times out" ? waitMs : undefined,
    });
    const outcome = expect(generated).rejects.toMatchObject({
      message: expect.stringContaining(diagnostic),
    });
    await Promise.all([outcome, vi.advanceTimersByTimeAsync(waitMs)]);
    await expect(generated).rejects.toThrow("task-1");
    if (mode === "disconnects") {
      await expect(generated).rejects.toBe(disconnected);
      await expect(generated).rejects.toThrow(/runway API.*download its output/);
    }
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(mode === "disconnects" ? 0 : 1);
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("preserves request timeout errors after a completed task", async () => {
  vi.useFakeTimers();
  try {
    const timeout = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
    mockTaskResponse({ status: "SUCCEEDED", output: [outputUrl] });
    fetchWithTimeoutMock.mockRejectedValue(timeout);
    const outcome = expect(generateVideo()).rejects.toBe(timeout);
    await Promise.all([outcome, vi.runAllTimersAsync()]);
    expect(timeout.message).toContain("request timed out");
    expect(timeout.message).toContain("task-1");
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

type FailureSetup = () => ReturnType<typeof mockSubmission>;
const failures: Record<string, [Request, FailureSetup?] | FailureSetup> = {
  "durationSeconds must be a positive duration": [{ durationSeconds: 0.4 }],
  "Runway video-to-video currently requires model aleph2.": [
    { model: "gen4_aleph", inputVideos: [{ url: "https://example.com/input.mp4" }] },
  ],
  "Runway video generation failed: malformed JSON response": () =>
    mockSubmission(response("{ not json", "application/json")),
  "Runway video status response missing task status": () => mockTaskResponse({}),
  "Runway video status response returned unknown task status: UNKNOWN": () =>
    mockTaskResponse({ status: " UNKNOWN " }),
  "Runway video status response returned unknown task status: succeeded": () =>
    mockTaskResponse({ status: "succeeded", output: [outputUrl] }),
  "trimmed string failure": () =>
    mockTaskResponse({ status: " FAILED ", failure: "  trimmed string failure  " }),
  "trimmed object failure": () =>
    mockTaskResponse({ status: " CANCELLED ", failure: { message: "  trimmed object failure  " } }),
  "Runway video generation failed": () => mockTaskResponse({ status: "FAILED", failure: " " }),
  "Runway video generation cancelled": () =>
    mockTaskResponse({ status: "CANCELLED", failure: { message: 42 } }),
  "Runway video generation response missing task id": () =>
    mockSubmission(Response.json({ status: "FAILED", failure: "must validate id first" })),
  "Runway video generation completed with malformed output URLs": () =>
    mockTaskResponse({ status: "SUCCEEDED", output: outputUrl }),
  "Runway generated video download: malformed video response": () =>
    mockSuccessfulTask([], response("")),
};
it.each(Object.entries(failures))("rejects: %s", async (error, testCase) => {
  const [request, setup]: [Request, FailureSetup?] =
    typeof testCase === "function" ? [{}, testCase] : testCase;
  const release = setup?.();
  await expect(generateVideo(request)).rejects.toThrow(error);
  if (release) {
    expect(release).toHaveBeenCalledOnce();
  } else {
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  }
  if (error === "Runway video generation response missing task id") {
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  }
});

testVideoGenerationDeadlines({
  providerId: "runway",
  model: "gen4.5",
  pendingStatus: "RUNNING",
  loadPlugin: async () => plugin,
});
