import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import type {
  VideoGenerationProvider,
  VideoGenerationRequest,
} from "openclaw/plugin-sdk/video-generation";
import { generateVideo as generateRuntimeVideo } from "openclaw/plugin-sdk/video-generation-runtime";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const { postJsonRequestMock, fetchWithTimeoutMock, resolveApiKeyForProviderMock } =
  getProviderHttpMocks();

let provider: VideoGenerationProvider;

beforeAll(async () => {
  const { default: plugin } = await import("./index.js");
  const registered = capturePluginRegistration(plugin).videoGenerationProviders[0];
  if (!registered) {
    throw new Error("Orvado plugin did not register video generation");
  }
  provider = registered;
});

installProviderHttpMockCleanup();

beforeEach(() => {
  resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "orvado-test-key" });
});

afterEach(() => {
  vi.useRealTimers();
});

const PROMPT = "Slow dolly shot of a ceramic cup on linen, morning light";
const FIRST_FRAME = "https://cdn.example.com/first.png";
const LAST_FRAME = "https://cdn.example.com/last.png";
const REF_VIDEO = "https://cdn.example.com/ref.mp4";
const REF_AUDIO = "https://cdn.example.com/ref.mp3";
const OUTPUT = "https://cdn.example.com/out.mp4";
const MODEL = "kling-4.0";
const API = "https://orvado.dev/v1/async/videos";

type Request = Partial<VideoGenerationRequest>;

function generate(req: Request = {}) {
  return provider.generateVideo({
    provider: "orvado",
    model: MODEL,
    prompt: PROMPT,
    cfg: {},
    ...req,
  });
}

function submitResponse(payload: unknown) {
  const release = vi.fn(async () => {});
  postJsonRequestMock.mockResolvedValueOnce({ response: Response.json(payload), release });
  return release;
}

function pollResponse(payload: unknown) {
  fetchWithTimeoutMock.mockResolvedValueOnce(Response.json(payload));
}

function mockVideoSuccess(params?: { pending?: boolean; model?: string; taskId?: string }) {
  const model = params?.model ?? MODEL;
  const taskId = params?.taskId ?? "at_task/1";
  const release = submitResponse({
    id: taskId,
    object: "video.task",
    model,
    status: "queued",
    billing_status: "held",
    result: null,
    error: null,
  });
  if (params?.pending) {
    pollResponse({ id: taskId, model, status: "queued", result: null, error: null });
    pollResponse({ id: taskId, model, status: "running", result: null, error: null });
  }
  pollResponse({
    id: taskId,
    object: "video.task",
    model,
    status: "completed",
    billing_status: "settled",
    result: { videos: [{ url: OUTPUT }] },
    error: null,
  });
  fetchWithTimeoutMock.mockResolvedValueOnce(
    new Response("mp4-bytes", { headers: { "content-type": "video/mp4" } }),
  );
  return release;
}

function expectSubmitBody(body: Record<string, unknown>) {
  expect(postJsonRequestMock).toHaveBeenCalledWith(
    expect.objectContaining({
      url: API,
      body,
    }),
  );
  const call = postJsonRequestMock.mock.calls[0]?.[0];
  const headers =
    typeof call === "object" && call !== null && "headers" in call ? call.headers : undefined;
  const idempotencyKey = headers instanceof Headers ? headers.get("idempotency-key") : undefined;
  expect(idempotencyKey).toMatch(/^openclaw-[0-9a-f-]+$/u);
}

it.each<{
  model: string;
  request: Request;
  expectedBody: Record<string, unknown>;
  pending?: boolean;
}>([
  {
    model: "kling-4.0",
    pending: true,
    request: { durationSeconds: 8, resolution: "1080P", aspectRatio: "16:9", timeoutMs: 20_000 },
    expectedBody: {
      model: "kling-4.0",
      prompt: PROMPT,
      duration: 8,
      resolution: "1080p",
      aspect_ratio: "16:9",
    },
  },
  {
    model: "seedance-2.6",
    request: {
      model: "seedance-2.6",
      durationSeconds: 5,
      resolution: "4K",
      aspectRatio: "9:16",
      audio: false,
      inputImages: [
        { url: FIRST_FRAME, role: "first_frame" },
        { url: LAST_FRAME, role: "last_frame" },
      ],
      inputAudios: [{ url: REF_AUDIO }],
    },
    expectedBody: {
      model: "seedance-2.6",
      prompt: PROMPT,
      duration: 5,
      resolution: "4k",
      aspect_ratio: "9:16",
      generate_audio: false,
      content: [
        { type: "image_url", image_url: { url: FIRST_FRAME }, role: "first_frame" },
        { type: "image_url", image_url: { url: LAST_FRAME }, role: "last_frame" },
        { type: "audio_url", audio_url: { url: REF_AUDIO }, role: "reference_audio" },
      ],
    },
  },
  {
    model: "magi-2",
    request: {
      model: "magi-2",
      durationSeconds: 6,
      resolution: "1080P",
      inputVideos: [{ url: REF_VIDEO }],
    },
    expectedBody: {
      model: "magi-2",
      prompt: PROMPT,
      duration: 6,
      resolution: "1080p",
      content: [{ type: "video_url", video_url: { url: REF_VIDEO }, role: "reference_video" }],
    },
  },
  {
    model: "runway-gen-4-turbo",
    request: {
      model: "runway-gen-4-turbo",
      durationSeconds: 5,
      resolution: "720P",
      inputImages: [{ url: FIRST_FRAME }],
    },
    expectedBody: {
      model: "runway-gen-4-turbo",
      prompt: PROMPT,
      duration: 5,
      resolution: "720p",
      content: [{ type: "image_url", image_url: { url: FIRST_FRAME }, role: "first_frame" }],
    },
  },
  {
    model: "unlisted-video-model",
    request: {
      model: "unlisted-video-model",
      durationSeconds: 7,
      resolution: "720P",
      aspectRatio: "1:1",
    },
    expectedBody: {
      model: "unlisted-video-model",
      prompt: PROMPT,
      duration: 7,
      resolution: "720p",
      aspect_ratio: "1:1",
    },
  },
])(
  "submits $model, polls /v1/async/videos/{id}, and downloads output",
  async ({ model, request, expectedBody, pending }) => {
    vi.useFakeTimers();
    const release = mockVideoSuccess({ model, pending });
    const run = generate(request);
    await vi.runAllTimersAsync();

    expect(await run).toMatchObject({
      model,
      videos: [{ buffer: Buffer.from("mp4-bytes"), mimeType: "video/mp4" }],
      metadata: {
        taskId: "at_task/1",
        outputUrls: [OUTPUT],
        billingStatus: "settled",
      },
    });
    expectSubmitBody(expectedBody);
    expect(fetchWithTimeoutMock.mock.calls[0]?.[0]).toBe(`${API}/at_task%2F1`);
    expect(fetchWithTimeoutMock.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      OUTPUT,
      { method: "GET" },
    ]);
    expect(release).toHaveBeenCalledOnce();
  },
);

it("returns immediately when submit already reports completed status", async () => {
  const release = submitResponse({
    id: "at_fast",
    object: "video.task",
    model: MODEL,
    status: "completed",
    billing_status: "settled",
    result: { videos: [{ url: OUTPUT }] },
    error: null,
  });
  fetchWithTimeoutMock.mockResolvedValueOnce(
    new Response("mp4-bytes", { headers: { "content-type": "video/mp4" } }),
  );

  const result = await generate();
  expect(result.metadata).toMatchObject({ taskId: "at_fast", outputUrls: [OUTPUT] });
  expect(fetchWithTimeoutMock).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it("applies per-model capabilities through the shared video runtime", async () => {
  mockVideoSuccess({ model: "kling-4.0" });
  const result = await generateRuntimeVideo(
    {
      cfg: {},
      prompt: PROMPT,
      modelOverride: "orvado/kling-4.0",
      durationSeconds: 10,
      resolution: "1080P",
      audio: true,
    },
    {
      getProvider: () => provider,
      listProviders: () => [provider],
      getProviderEnvVars: () => [],
      log: { warn: vi.fn(), debug: vi.fn() },
    },
  );

  expectSubmitBody({
    model: "kling-4.0",
    prompt: PROMPT,
    duration: 10,
    resolution: "1080p",
  });
  expect(result.ignoredOverrides).toEqual([{ key: "audio", value: true }]);
});

it("preserves duration, resolution, and aspectRatio for unlisted video models through the shared video runtime", async () => {
  mockVideoSuccess({ model: "unlisted-video-model" });
  const result = await generateRuntimeVideo(
    {
      cfg: {},
      prompt: PROMPT,
      modelOverride: "orvado/unlisted-video-model",
      durationSeconds: 7,
      resolution: "720P",
      aspectRatio: "1:1",
    },
    {
      getProvider: () => provider,
      listProviders: () => [provider],
      getProviderEnvVars: () => [],
      log: { warn: vi.fn(), debug: vi.fn() },
    },
  );

  expectSubmitBody({
    model: "unlisted-video-model",
    prompt: PROMPT,
    duration: 7,
    resolution: "720p",
    aspect_ratio: "1:1",
  });
  expect(result.ignoredOverrides).toEqual([]);
});

it.each(["toString", "constructor", "__proto__"])(
  "falls back safely to the generic video spec for inherited Object.prototype key %s",
  async (modelId) => {
    const resolved = await provider.resolveModelCapabilities?.({
      provider: "orvado",
      model: modelId,
      cfg: {},
    });
    expect(resolved).toMatchObject({
      generate: {
        supportsDuration: true,
        supportsAspectRatio: true,
        supportsResolution: true,
        supportsAudio: true,
      },
      imageToVideo: { enabled: true, maxInputImages: 4 },
      videoToVideo: { enabled: true, maxInputVideos: 1 },
    });

    mockVideoSuccess({ model: modelId });
    const result = await generateRuntimeVideo(
      {
        cfg: {},
        prompt: PROMPT,
        modelOverride: `orvado/${modelId}`,
        durationSeconds: 7,
        resolution: "720P",
        aspectRatio: "1:1",
      },
      {
        getProvider: () => provider,
        listProviders: () => [provider],
        getProviderEnvVars: () => [],
        log: { warn: vi.fn(), debug: vi.fn() },
      },
    );

    expectSubmitBody({
      model: modelId,
      prompt: PROMPT,
      duration: 7,
      resolution: "720p",
      aspect_ratio: "1:1",
    });
    expect(result.ignoredOverrides).toEqual([]);
  },
);

it.each<{
  label: string;
  taskId: string;
  poll: Record<string, unknown>;
  expectedPattern: RegExp;
}>([
  {
    label: "completed with empty videos",
    taskId: "at_empty_fallback_stop",
    poll: { id: "at_empty_fallback_stop", status: "completed", result: { videos: [] } },
    expectedPattern: /completed without output video URLs.*at_empty_fallback_stop/,
  },
  {
    label: "submission_unknown",
    taskId: "at_submit_unknown",
    poll: {
      id: "at_submit_unknown",
      status: "submission_unknown",
      error: { message: "upstream timed out after dispatch" },
    },
    expectedPattern: /upstream timed out after dispatch.*at_submit_unknown/,
  },
  {
    label: "reconciliation_required",
    taskId: "at_reconcile",
    poll: { id: "at_reconcile", status: "reconciliation_required" },
    expectedPattern: /reconciliation_required.*at_reconcile/,
  },
])(
  "preserves taskId and stops fallback through the shared video runtime on $label",
  async ({ taskId, poll, expectedPattern }) => {
    submitResponse({ id: taskId, model: MODEL, status: "queued" });
    pollResponse(poll);
    const fallbackGenerateVideo = vi.fn(async () => ({
      videos: [{ buffer: Buffer.from("fallback-mp4"), mimeType: "video/mp4" }],
      model: "backup-video",
    }));
    const fallbackProvider: VideoGenerationProvider = {
      id: "fallback",
      label: "Fallback",
      defaultModel: "backup-video",
      models: ["backup-video"],
      capabilities: {
        generate: { maxVideos: 1, supportsDuration: true, supportsResolution: true },
        imageToVideo: { enabled: false },
        videoToVideo: { enabled: false },
      },
      generateVideo: fallbackGenerateVideo,
    };

    await expect(
      generateRuntimeVideo(
        {
          cfg: {
            agents: {
              defaults: {
                mediaModels: {
                  video: {
                    primary: "orvado/kling-4.0",
                    fallbacks: ["fallback/backup-video"],
                  },
                },
              },
            },
          },
          prompt: PROMPT,
        },
        {
          getProvider: (id) => (id === "orvado" ? provider : fallbackProvider),
          listProviders: () => [provider, fallbackProvider],
          getProviderEnvVars: () => [],
          log: { warn: vi.fn(), debug: vi.fn() },
        },
      ),
    ).rejects.toThrow(expectedPattern);

    expect(fallbackGenerateVideo).not.toHaveBeenCalled();
  },
);

it("still falls back to a configured backup provider when Orvado reports a terminal failed status", async () => {
  submitResponse({ id: "at_terminal_fail", model: MODEL, status: "queued" });
  pollResponse({
    id: "at_terminal_fail",
    status: "failed",
    error: { code: "CONTENT_POLICY", message: "Blocked by moderation" },
  });
  const fallbackGenerateVideo = vi.fn(async () => ({
    videos: [{ buffer: Buffer.from("fallback-mp4"), mimeType: "video/mp4" }],
    model: "backup-video",
  }));
  const fallbackProvider: VideoGenerationProvider = {
    id: "fallback",
    label: "Fallback",
    defaultModel: "backup-video",
    models: ["backup-video"],
    capabilities: {
      generate: { maxVideos: 1, supportsDuration: true, supportsResolution: true },
      imageToVideo: { enabled: false },
      videoToVideo: { enabled: false },
    },
    generateVideo: fallbackGenerateVideo,
  };

  const result = await generateRuntimeVideo(
    {
      cfg: {
        agents: {
          defaults: {
            mediaModels: {
              video: {
                primary: "orvado/kling-4.0",
                fallbacks: ["fallback/backup-video"],
              },
            },
          },
        },
      },
      prompt: PROMPT,
    },
    {
      getProvider: (id) => (id === "orvado" ? provider : fallbackProvider),
      listProviders: () => [provider, fallbackProvider],
      getProviderEnvVars: () => [],
      log: { warn: vi.fn(), debug: vi.fn() },
    },
  );

  expect(fallbackGenerateVideo).toHaveBeenCalledOnce();
  expect(result.provider).toBe("fallback");
});

it("keeps the completed task ID when video download fails", async () => {
  vi.useFakeTimers();
  submitResponse({ id: "at_dl_fail", model: MODEL, status: "queued" });
  pollResponse({
    id: "at_dl_fail",
    model: MODEL,
    status: "completed",
    result: { videos: [{ url: OUTPUT }] },
  });
  fetchWithTimeoutMock.mockImplementation(async () => new Response(null, { status: 503 }));

  const outcome = expect(generate()).rejects.toThrow(/503.*at_dl_fail/);
  await Promise.all([outcome, vi.runAllTimersAsync()]);
  expect(postJsonRequestMock).toHaveBeenCalledOnce();
  expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(3);
});

it("uses configured baseUrl override from models.providers.orvado", async () => {
  const release = submitResponse({
    id: "at_custom",
    model: MODEL,
    status: "completed",
    result: { videos: [{ url: OUTPUT }] },
  });
  fetchWithTimeoutMock.mockResolvedValueOnce(
    new Response("mp4-bytes", { headers: { "content-type": "video/mp4" } }),
  );

  await generate({
    cfg: {
      models: {
        providers: {
          orvado: {
            baseUrl: "https://proxy.orvado.example/v1/",
            models: [],
          },
        },
      },
    },
  });

  expect(postJsonRequestMock).toHaveBeenCalledWith(
    expect.objectContaining({
      url: "https://proxy.orvado.example/v1/async/videos",
    }),
  );
  expect(release).toHaveBeenCalledOnce();
});

it.each<{ error: string; request: Request; submit?: unknown; poll?: unknown }>([
  { error: "non-empty prompt", request: { prompt: "   " } },
  {
    error: "cannot combine input images and input videos",
    request: {
      model: "seedance-2.6",
      inputImages: [{ url: FIRST_FRAME }],
      inputVideos: [{ url: REF_VIDEO }],
    },
  },
  {
    error: "does not support input images",
    request: { model: "kling-4.0-flash", inputImages: [{ url: FIRST_FRAME }] },
  },
  {
    error: "requires a first_frame input image",
    request: { model: "runway-gen-4-turbo" },
  },
  {
    error: "does not support video reference inputs",
    request: { model: "kling-4.0", inputVideos: [{ url: REF_VIDEO }] },
  },
  {
    error: "does not support audio reference inputs",
    request: { model: "magi-2", inputAudios: [{ url: REF_AUDIO }] },
  },
  {
    error: "requires a public https:// URL",
    request: { inputImages: [{ buffer: Buffer.from("png"), mimeType: "image/png" }] },
  },
  {
    error: "requires a public https:// URL",
    request: { inputImages: [{ url: "http://insecure.example.com/frame.png" }] },
  },
  {
    error: 'does not support input image role "last_frame"',
    request: {
      model: "runway-gen-4.5",
      inputImages: [{ url: LAST_FRAME, role: "last_frame" }],
    },
  },
  {
    error: 'resolution "4K" is not supported',
    request: { model: "kling-4.0", resolution: "4K" },
  },
  {
    error: 'aspect ratio "4:3" is not supported',
    request: { model: "kling-4.0", aspectRatio: "4:3" },
  },
  {
    error: "missing task id",
    request: {},
    submit: { status: "queued" },
  },
  {
    error: "Orvado video generation failed (CONTENT_POLICY): Blocked by moderation",
    request: {},
    submit: { id: "at_fail", status: "queued" },
    poll: {
      id: "at_fail",
      status: "failed",
      error: { code: "CONTENT_POLICY", message: "Blocked by moderation" },
    },
  },
  {
    error: 'task ended with status "cancelled"',
    request: {},
    submit: { id: "at_cancel", status: "queued" },
    poll: { id: "at_cancel", status: "cancelled" },
  },
  {
    error: "unknown status: mystery",
    request: {},
    submit: { id: "at_unknown", status: "queued" },
    poll: { id: "at_unknown", status: "mystery" },
  },
  {
    error: "completed without output video URLs.; orvado video task at_empty completed",
    request: {},
    submit: { id: "at_empty", status: "queued" },
    poll: { id: "at_empty", status: "completed", result: { videos: [] } },
  },
])("rejects invalid or failed requests: $error", async ({ error, request, submit, poll }) => {
  if (submit) {
    submitResponse(submit);
  }
  if (poll) {
    pollResponse(poll);
  }
  await expect(generate(request)).rejects.toThrow(error);
  expect(postJsonRequestMock).toHaveBeenCalledTimes(submit ? 1 : 0);
  expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(poll ? 1 : 0);
});
