import {
  capturePluginRegistration,
  createRuntimeEnv,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  requireFirstPostJsonRecordRequest,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { VideoGenerationRequest } from "openclaw/plugin-sdk/video-generation";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { testVideoGenerationDeadlines } from "../test-support/video-generation-deadline.test-support.js";

const { postJsonRequestMock, fetchWithTimeoutMock, resolveProviderHttpRequestConfigMock } =
  getProviderHttpMocks();

let buildRunwayVideoGenerationProvider: typeof import("./video-generation-provider.js").buildRunwayVideoGenerationProvider;

beforeAll(async () => {
  ({ buildRunwayVideoGenerationProvider } = await import("./video-generation-provider.js"));
});

installProviderHttpMockCleanup();

function generateVideo(request: Partial<VideoGenerationRequest> = {}) {
  return buildRunwayVideoGenerationProvider().generateVideo({
    provider: "runway",
    model: "gen4.5",
    prompt: "a tiny lobster DJ under neon lights",
    cfg: {},
    ...request,
  });
}

function mockTaskResponse(payload: unknown) {
  postJsonRequestMock.mockResolvedValueOnce({
    response: Response.json({ id: "task-1" }),
    release: vi.fn(async () => {}),
  });
  fetchWithTimeoutMock.mockResolvedValueOnce(Response.json(payload));
}

function mockSuccessfulTask(
  video = new Response("mp4-bytes", { headers: { "content-type": "video/webm" } }),
) {
  mockTaskResponse({
    id: "task-1",
    status: "SUCCEEDED",
    output: ["https://example.com/out.mp4"],
  });
  fetchWithTimeoutMock.mockResolvedValueOnce(video);
}

describe("runway video generation provider", () => {
  it("keeps the resolved proxy and private-network route while polling", async () => {
    const dispatcherPolicy = {
      mode: "explicit-proxy" as const,
      proxyUrl: "http://proxy.example:8080",
    };
    resolveProviderHttpRequestConfigMock.mockImplementationOnce((params) => ({
      baseUrl: params.defaultBaseUrl,
      headers: new Headers(params.defaultHeaders),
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

  it("registers media-only API-key onboarding alongside video generation", async () => {
    const { default: plugin } = await import("./index.js");
    const captured = capturePluginRegistration(plugin);

    expect(captured.videoGenerationProviders.map((provider) => provider.id)).toEqual(["runway"]);
    expect(captured.modelCatalogProviders).toEqual([]);
    expect(captured.providers).toHaveLength(1);
    expect(captured.providers[0]).toMatchObject({
      id: "runway",
      docsPath: "/providers/runway",
      envVars: ["RUNWAYML_API_SECRET", "RUNWAY_API_KEY"],
    });

    const choice = resolveProviderPluginChoice({
      providers: captured.providers,
      choice: "runway-api-key",
    });
    expect(choice?.method.id).toBe("api-key");
    expect(choice?.method.starterModel).toBeUndefined();
    expect(choice?.wizard?.onboardingScopes).toEqual(["image-generation"]);
    if (!choice?.method.validateNonInteractive) {
      throw new Error("expected Runway non-interactive API-key validation");
    }

    const resolveApiKey = vi.fn(async () => ({ key: "runway-test-key", source: "flag" as const }));
    expect(
      await choice.method.validateNonInteractive({
        authChoice: "runway-api-key",
        config: {},
        baseConfig: {},
        opts: { runwayApiKey: "runway-test-key" },
        runtime: createRuntimeEnv(),
        resolveApiKey,
      }),
    ).toBe(true);
    expect(resolveApiKey).toHaveBeenCalledWith({
      provider: "runway",
      flagValue: "runway-test-key",
      flagName: "--runway-api-key",
      envVar: "RUNWAYML_API_SECRET",
    });
  });

  it("submits a text-to-video task, polls it, and downloads the output", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      mockSuccessfulTask();
      const result = await generateVideo({ durationSeconds: 4, aspectRatio: "16:9" });

      expect(postJsonRequestMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          url: "https://api.dev.runwayml.com/v1/text_to_video",
          body: {
            model: "gen4.5",
            promptText: "a tiny lobster DJ under neon lights",
            ratio: "1280:720",
            duration: 4,
          },
        }),
      );
      expect(fetchWithTimeoutMock).toHaveBeenNthCalledWith(
        1,
        "https://api.dev.runwayml.com/v1/tasks/task-1",
        expect.objectContaining({ method: "GET", headers: expect.any(Headers) }),
        120000,
        fetch,
      );
      expect(result.videos).toEqual([
        expect.objectContaining({ fileName: "video-1.webm", buffer: Buffer.from("mp4-bytes") }),
      ]);
      expect(result.metadata).toMatchObject({
        taskId: "task-1",
        status: "SUCCEEDED",
        endpoint: "/v1/text_to_video",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects an empty generated video", async () => {
    mockSuccessfulTask(new Response("", { headers: { "content-type": "video/mp4" } }));

    await expect(generateVideo()).rejects.toThrow(
      "Runway generated video download: malformed video response",
    );
  });

  it("authenticates video generation with a resolved file SecretRef provider overlay", async () => {
    const sourceConfig: OpenClawConfig = {
      models: {
        providers: {
          runway: {
            baseUrl: "",
            models: [],
            apiKey: { source: "file", provider: "x", id: "/runway" },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(
      {
        models: {
          providers: { runway: { baseUrl: "", models: [], apiKey: "runway-resolved-test-key" } },
        },
      },
      sourceConfig,
    );
    const providerAuth = await import("openclaw/plugin-sdk/provider-auth-runtime");
    const realAuth = await vi.importActual<
      typeof import("openclaw/plugin-sdk/provider-auth-runtime")
    >("openclaw/plugin-sdk/provider-auth-runtime");
    try {
      await vi
        .mocked(providerAuth.resolveApiKeyForProvider)
        .withImplementation(realAuth.resolveApiKeyForProvider, async () => {
          mockSuccessfulTask();
          await generateVideo({ cfg: sourceConfig, authStore: { version: 1, profiles: {} } });

          const { headers } = requireFirstPostJsonRecordRequest(
            postJsonRequestMock,
            "Runway create request",
          );
          if (!(headers instanceof Headers)) {
            throw new Error("expected Runway request headers");
          }
          expect(headers.get("authorization")).toBe("Bearer runway-resolved-test-key");
        });
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it("rejects generated video downloads that exceed the configured media cap", async () => {
    mockSuccessfulTask(new Response("too-large", { headers: { "content-type": "video/mp4" } }));

    await expect(
      generateVideo({ cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } } }),
    ).rejects.toThrow("Runway generated video download exceeds 1 bytes");
  });

  it("does not round malformed duration values into create requests", async () => {
    mockSuccessfulTask();
    await generateVideo({ durationSeconds: 4.5, aspectRatio: "16:9" });

    expect(postJsonRequestMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: expect.objectContaining({ duration: 5 }) }),
    );
  });

  it("accepts local image buffers by converting them into data URIs", async () => {
    mockSuccessfulTask();
    await generateVideo({
      model: "gen4_turbo",
      prompt: "animate this frame",
      inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
      aspectRatio: "1:1",
      durationSeconds: 6,
    });

    expect(postJsonRequestMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: "https://api.dev.runwayml.com/v1/image_to_video",
        body: expect.objectContaining({
          promptImage: "data:image/png;base64,cG5nLWJ5dGVz",
          ratio: "960:960",
          duration: 6,
        }),
      }),
    );
  });

  it.each(["veo3.1", "veo3.1_fast", "veo3"])(
    "rejects square image requests for %s before egress but preserves HD portrait",
    async (model) => {
      const inputImages = [{ url: "https://example.com/frame.png" }];
      await expect(generateVideo({ model, inputImages, aspectRatio: "1:1" })).rejects.toThrow(
        "16:9 or 9:16",
      );
      expect(postJsonRequestMock).not.toHaveBeenCalled();
      mockSuccessfulTask();
      await generateVideo({ model, inputImages, size: "1080:1920" });
      expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
        ratio: "1080:1920",
      });
    },
  );

  it.each([
    ["veo3", undefined, 8],
    ["veo3.1", undefined, 4],
    ["veo3.1_fast", 5.8, 6],
    ["veo3.1", 8, 8],
  ] as const)(
    "sends %s with requested duration %s as %s",
    async (model, durationSeconds, duration) => {
      mockSuccessfulTask();
      await generateVideo({ model, durationSeconds });
      expect(requireFirstPostJsonRecordRequest(postJsonRequestMock, "Runway").body).toMatchObject({
        duration,
      });
    },
  );

  it.each([
    ["veo3", 4],
    ["veo3.1", 4.5],
    ["veo3.1_fast", 7],
  ] as const)(
    "refuses unsupported duration for %s (%s) before egress",
    async (model, durationSeconds) => {
      await expect(generateVideo({ model, durationSeconds })).rejects.toThrow(
        "requires durationSeconds",
      );
      expect(postJsonRequestMock).not.toHaveBeenCalled();
    },
  );

  it("requires gen4_aleph for video-to-video", async () => {
    await expect(
      generateVideo({ inputVideos: [{ url: "https://example.com/input.mp4" }] }),
    ).rejects.toThrow("Runway video-to-video currently requires model gen4_aleph.");
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  });

  it("reports malformed create JSON with a provider-owned error", async () => {
    const release = vi.fn(async () => {});
    postJsonRequestMock.mockResolvedValueOnce({
      response: new Response("{ not json", { headers: { "content-type": "application/json" } }),
      release,
    });

    await expect(generateVideo()).rejects.toThrow(
      "Runway video generation failed: malformed JSON response",
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("rejects status responses missing a task status", async () => {
    mockTaskResponse({ id: "task-1", output: ["https://example.com/out.mp4"] });

    await expect(generateVideo()).rejects.toThrow(
      "Runway video status response missing task status",
    );
  });

  it("rejects malformed completed output URLs", async () => {
    mockTaskResponse({
      id: "task-1",
      status: "SUCCEEDED",
      output: "https://example.com/out.mp4",
    });

    await expect(generateVideo()).rejects.toThrow(
      "Runway video generation completed with malformed output URLs",
    );
  });
});

testVideoGenerationDeadlines({
  providerId: "runway",
  model: "gen4.5",
  pendingStatus: "RUNNING",
  loadPlugin: async () => (await import("./index.js")).default,
});
