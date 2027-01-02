import "openclaw/plugin-sdk/image-generation";
import "openclaw/plugin-sdk/media-generation-runtime";
import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIImageGenerationProvider } from "./image-generation-provider.js";
import {
  codexImageFallbackConfig,
  createCodexApiKeyAuthStore,
  createCodexOAuthAuthStore,
  createCodexTokenAuthStore,
  createMixedCodexAuthStore,
  createMixedOpenAIAuthStore,
  openAIImageConfig,
} from "./image-generation-provider.test-support.js";

const {
  ensureAuthProfileStoreAsyncMock,
  isProviderApiKeyConfiguredAsyncMock,
  listProfilesForProviderMock,
  resolveApiKeyForProviderMock,
  postJsonRequestMock,
  postMultipartRequestMock,
  assertOkOrThrowHttpErrorMock,
  resolveProviderHttpRequestConfigMock,
  sanitizeConfiguredModelProviderRequestMock,
  logInfoMock,
} = vi.hoisted(() => ({
  ensureAuthProfileStoreAsyncMock: vi.fn<() => Promise<AuthProfileStore>>(async () => ({
    version: 1,
    profiles: {},
  })),
  isProviderApiKeyConfiguredAsyncMock: vi.fn<
    (params: { provider: string; agentDir?: string }) => Promise<boolean>
  >(async () => false),
  listProfilesForProviderMock: vi.fn(
    (store: { profiles?: Record<string, { provider?: string }> }, provider: string) =>
      Object.entries(store.profiles ?? {})
        .filter(([, profile]) => profile.provider === provider)
        .map(([profileId]) => profileId),
  ),
  resolveApiKeyForProviderMock: vi.fn(
    async (_params?: AuthResolutionCall): Promise<Partial<AuthResolutionResult>> => ({
      apiKey: "openai-key",
    }),
  ),
  postJsonRequestMock: vi.fn(),
  postMultipartRequestMock: vi.fn(),
  assertOkOrThrowHttpErrorMock: vi.fn(async () => {}),
  resolveProviderHttpRequestConfigMock:
    vi.fn<typeof import("openclaw/plugin-sdk/provider-http").resolveProviderHttpRequestConfig>(),
  sanitizeConfiguredModelProviderRequestMock: vi.fn((request) => request),
  logInfoMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>()),
  ensureAuthProfileStoreAsync: ensureAuthProfileStoreAsyncMock,
  isProviderApiKeyConfiguredAsync: isProviderApiKeyConfiguredAsyncMock,
  listProfilesForProvider: listProfilesForProviderMock,
}));

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", () => ({
  resolveApiKeyForProvider: resolveApiKeyForProviderMock,
}));

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>();
  resolveProviderHttpRequestConfigMock.mockImplementation(actual.resolveProviderHttpRequestConfig);
  return {
    ...actual,
    assertOkOrThrowHttpError: assertOkOrThrowHttpErrorMock,
    postJsonRequest: postJsonRequestMock,
    postMultipartRequest: postMultipartRequestMock,
    readProviderJsonResponse: async (response: { json(): Promise<unknown> }) => response.json(),
    resolveProviderHttpRequestConfig: resolveProviderHttpRequestConfigMock,
    sanitizeConfiguredModelProviderRequest: sanitizeConfiguredModelProviderRequestMock,
  };
});

vi.mock("openclaw/plugin-sdk/logging-core", () => ({
  createSubsystemLogger: vi.fn(() => ({
    info: logInfoMock,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })),
}));

const noopRelease = async () => {};
const generatedPngRequest = {
  response: {
    json: async () => ({ data: [{ b64_json: Buffer.from("png-bytes").toString("base64") }] }),
  },
  release: noopRelease,
};

function mockGeneratedPngResponse() {
  postJsonRequestMock.mockResolvedValue(generatedPngRequest);
  postMultipartRequestMock.mockResolvedValue(generatedPngRequest);
}

function mockCodexRawStream(body: string) {
  postJsonRequestMock.mockImplementation(async () => ({
    response: new Response(body),
    release: noopRelease,
  }));
}

function mockCodexEvents(events: readonly unknown[]) {
  mockCodexRawStream(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

function imageItem(
  result: string | null = Buffer.from("codex-image").toString("base64"),
  status?: string,
) {
  return { type: "image_generation_call", result, ...(status ? { status } : {}) };
}

function done(item = imageItem()) {
  return { type: "response.output_item.done", item };
}

function completed(output: unknown[] = []) {
  return { type: "response.completed", response: { output } };
}

function mockCodexImageStream() {
  mockCodexEvents([done(), completed()]);
}

function mockCodexAuthOnly() {
  resolveApiKeyForProviderMock.mockImplementation(async (params?: { provider?: string }) =>
    params?.provider === "openai"
      ? { apiKey: "codex-key", source: "profile:openai:default", mode: "oauth" }
      : {},
  );
}

type ProviderHttp = typeof import("openclaw/plugin-sdk/provider-http");
type RequestCall = Parameters<ProviderHttp["postJsonRequest"]>[0];
type AuthResolutionCall = Parameters<
  typeof import("openclaw/plugin-sdk/provider-auth-runtime").resolveApiKeyForProvider
>[0];
type AuthResolutionResult = Awaited<
  ReturnType<typeof import("openclaw/plugin-sdk/provider-auth-runtime").resolveApiKeyForProvider>
>;

function jsonRequestCall(callIndex = 0): RequestCall {
  return expectDefined(
    postJsonRequestMock.mock.calls[callIndex],
    "JSON request call",
  )[0] as RequestCall;
}

function multipartRequestCall(callIndex = 0): RequestCall {
  return expectDefined(
    postMultipartRequestMock.mock.calls[callIndex],
    "multipart request call",
  )[0] as RequestCall;
}

function httpConfigCall(callIndex = 0) {
  return expectDefined(
    resolveProviderHttpRequestConfigMock.mock.calls[callIndex],
    "HTTP config call",
  )[0];
}

describe("openai image generation provider", () => {
  const provider = buildOpenAIImageGenerationProvider({
    ensureAuthProfileStoreAsync: ensureAuthProfileStoreAsyncMock,
    listProfilesForProvider: listProfilesForProviderMock,
    isProviderApiKeyConfiguredAsync: isProviderApiKeyConfiguredAsyncMock,
  });
  const emptyConfig: OpenClawConfig = {};
  type OpenAIImageRequest = Parameters<typeof provider.generateImage>[0];
  const generateOpenAIImage = (
    prompt: string,
    request: Omit<Partial<OpenAIImageRequest>, "prompt" | "provider"> = {},
  ) =>
    provider.generateImage({
      provider: "openai",
      model: "gpt-image-2",
      prompt,
      cfg: emptyConfig,
      ...request,
    });

  afterEach(() => {
    ensureAuthProfileStoreAsyncMock.mockReset();
    ensureAuthProfileStoreAsyncMock.mockResolvedValue({ version: 1, profiles: {} });
    isProviderApiKeyConfiguredAsyncMock.mockReset();
    isProviderApiKeyConfiguredAsyncMock.mockResolvedValue(false);
    listProfilesForProviderMock.mockClear();
    resolveApiKeyForProviderMock.mockReset();
    resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "openai-key" });
    postJsonRequestMock.mockReset();
    postMultipartRequestMock.mockReset();
    assertOkOrThrowHttpErrorMock.mockClear();
    resolveProviderHttpRequestConfigMock.mockClear();
    sanitizeConfiguredModelProviderRequestMock.mockClear();
    logInfoMock.mockClear();
    vi.unstubAllEnvs();
  });

  beforeEach(mockGeneratedPngResponse);

  it.each(["none", "codex", "api-key"] as const)(
    "selects an image-capable credential with SIWC first and %s configured",
    async (additional) => {
      vi.stubEnv("OPENAI_API_KEY", "");
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "openai:siwc": {
            type: "oauth",
            provider: "openai",
            authFlow: "chatgpt-token-sharing",
            access: "siwc-access",
            refresh: "siwc-refresh",
            expires: Date.now() + 3_600_000,
          },
          ...(additional === "codex"
            ? createCodexTokenAuthStore().profiles
            : additional === "api-key"
              ? createCodexApiKeyAuthStore().profiles
              : {}),
        },
      };
      const realAuth = await vi.importActual<
        typeof import("openclaw/plugin-sdk/provider-auth-runtime")
      >("openclaw/plugin-sdk/provider-auth-runtime");
      resolveApiKeyForProviderMock.mockImplementation((params) =>
        realAuth.resolveApiKeyForProvider({ ...params, provider: "openai", store }),
      );
      if (additional !== "api-key") {
        mockCodexImageStream();
      }
      const request = generateOpenAIImage("Draw an avatar", {
        authStore: store,
        cfg: { auth: { order: { openai: Object.keys(store.profiles) } } },
      });
      if (additional === "none") {
        await expect(request).rejects.toThrow("OpenAI API key or Codex OAuth missing");
        expect(postJsonRequestMock).not.toHaveBeenCalled();
        expect(postMultipartRequestMock).not.toHaveBeenCalled();
        return;
      }
      expect((await request).images).toHaveLength(1);
      const call = jsonRequestCall();
      expect(new Headers(call.headers).get("authorization")).toBe(
        `Bearer ${additional === "codex" ? "codex-token" : "codex-api-key"}`,
      );
      expect(call.url).toBe(
        additional === "codex"
          ? "https://chatgpt.com/backend-api/codex/responses"
          : "https://api.openai.com/v1/images/generations",
      );
    },
  );

  it.each([false, true])(
    "sets private-network permission from browser opt-in: %s",
    async (allow) => {
      const cfg = openAIImageConfig({
        baseUrl: "http://127.0.0.1:44080/v1",
        ...(allow ? { apiKey: "local-noauth" } : {}),
      });
      if (allow) {
        cfg.browser = { ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } };
      }
      const result = await generateOpenAIImage("Private endpoint", {
        cfg,
        ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      });
      expect(jsonRequestCall()).toMatchObject({
        url: "http://127.0.0.1:44080/v1/images/generations",
        allowPrivateNetwork: allow,
        ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      });
      expect(result.images).toHaveLength(1);
    },
  );

  it("allows loopback for the synthetic mock-openai provider", async () => {
    await provider.generateImage({
      provider: "mock-openai",
      model: "gpt-image-2",
      prompt: "QA lighthouse",
      cfg: openAIImageConfig({ baseUrl: "http://127.0.0.1:44080/v1" }),
    });
    expect(jsonRequestCall()).toMatchObject({
      url: "http://127.0.0.1:44080/v1/images/generations",
      allowPrivateNetwork: true,
    });
  });

  it.each([false, true])("uses model image routing and headers for edit=%s", async (edit) => {
    vi.stubEnv("OPENCLAW_QA_ALLOW_LOCAL_IMAGE_PROVIDER", "1");

    const result = await generateOpenAIImage("Draw a QA lighthouse", {
      model: "gpt-image-1",
      inputImages: edit ? [{ buffer: Buffer.from("input"), mimeType: "image/png" }] : undefined,
      cfg: {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              headers: { "X-Provider-Control": "kept", "X-Route": "provider" },
              models: [
                {
                  id: "gpt-image-1",
                  name: "gpt-image-1",
                  api: "openai-responses",
                  baseUrl: "http://127.0.0.1:44080/v1",
                  headers: { "X-Image-Tenant": "tenant-a", "x-route": "model" },
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      },
    });

    expect(httpConfigCall().baseUrl).toBe("http://127.0.0.1:44080/v1");
    const request = edit ? multipartRequestCall() : jsonRequestCall();
    expect(request.url).toBe(`http://127.0.0.1:44080/v1/images/${edit ? "edits" : "generations"}`);
    expect(request.allowPrivateNetwork).toBe(true);
    expect(request.headers?.get("X-Image-Tenant")).toBe("tenant-a");
    expect(request.headers?.get("X-Provider-Control")).toBe("kept");
    expect(request.headers?.get("X-Route")).toBe("model");
    expect(result.images[0]?.buffer).toEqual(Buffer.from("png-bytes"));
  });

  it("names an untyped direct image from the bytes despite a different requested format", async () => {
    postJsonRequestMock.mockResolvedValueOnce({
      response: Response.json({ data: [{ b64_json: "iVBORw0KGgo=" }] }),
      release: noopRelease,
    });
    const result = await generateOpenAIImage("Landscape", { outputFormat: "jpeg" });
    expect(result.images[0]).toMatchObject({ mimeType: "image/png", fileName: "image-1.png" });
  });

  it("serializes a direct JPEG generation request and decodes its image", async () => {
    const result = await generateOpenAIImage("Landscape preview", {
      count: 2,
      size: "1024x640",
      quality: "low",
      outputFormat: "jpeg",
      providerOptions: {
        openai: {
          background: "opaque",
          moderation: "low",
          outputCompression: 60,
          user: "end-user-42",
        },
      },
    });
    expect(jsonRequestCall().url).toBe("https://api.openai.com/v1/images/generations");
    expect(jsonRequestCall().body).toEqual({
      model: "gpt-image-2",
      prompt: "Landscape preview",
      n: 2,
      size: "1024x640",
      quality: "low",
      output_format: "jpeg",
      background: "opaque",
      moderation: "low",
      output_compression: 60,
      user: "end-user-42",
    });
    expect(result).toEqual({
      model: "gpt-image-2",
      images: [
        { buffer: Buffer.from("png-bytes"), mimeType: "image/jpeg", fileName: "image-1.jpg" },
      ],
    });
  });
  describe("when OpenAI chat models are configured", () => {
    const configuredOpenAIFallback = codexImageFallbackConfig();
    beforeEach(() => {
      mockCodexAuthOnly();
      mockCodexImageStream();
    });

    async function rejectCodexHost(detail: string, header?: string) {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(JSON.stringify({ detail }), {
            status: 400,
            headers: header ? { [header]: "req-image-proof" } : {},
          }),
          "OpenAI Codex image generation failed",
        ),
      );
    }

    it("keeps the default Codex OAuth image model while the account accepts it", async () => {
      const result = await generateOpenAIImage("Draw with the default model", {
        authStore: { version: 1, profiles: {} },
        cfg: configuredOpenAIFallback,
      });

      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
      expect((jsonRequestCall().body as Record<string, unknown>).model).toBe("gpt-6-astra");
      expect(result.images[0]?.buffer).toEqual(Buffer.from("codex-image"));
    });

    it.each(["explicit", "filtered bare primary", "provider-derived"])(
      "retries on the selected agent's %s chat model after a Codex host rejection",
      async (source) => {
        await rejectCodexHost(
          "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.",
        );
        const result = await generateImage(
          {
            cfg:
              source !== "provider-derived"
                ? {
                    agents: {
                      entries: {
                        art: {
                          model:
                            source === "explicit"
                              ? "openai/gpt-6-luna"
                              : {
                                  primary: "unknown-host",
                                  fallbacks: ["openai/gpt-6-luna"],
                                },
                        },
                      },
                    },
                  }
                : {
                    agents: { entries: { art: {} } },
                    models: {
                      providers: {
                        openai: {
                          baseUrl: "https://chatgpt.com/backend-api/codex",
                          models: [
                            {
                              id: "gpt-6-luna",
                              name: "GPT-6 Luna",
                              reasoning: false,
                              input: ["text"],
                              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                              contextWindow: 128_000,
                              maxTokens: 8_192,
                            },
                          ],
                        },
                      },
                    },
                  },
            agentId: "art",
            modelOverride: "openai/gpt-image-2",
            prompt: "Draw a cube",
            authStore: createCodexOAuthAuthStore(),
          },
          { getProvider: () => provider, listProviders: () => [provider] },
        );
        expect(postJsonRequestMock).toHaveBeenCalledTimes(2);
        expect(jsonRequestCall(1).body).toMatchObject({ model: "gpt-6-luna" });
        expect(result.images[0]?.buffer).toEqual(Buffer.from("codex-image"));
      },
    );

    it.each([
      ["", "fast-image-host"],
      ["", "gpt-6-luna"],
      ["", "gpt-6-luna@openai:work"],
      ["", "openai/gpt-6-luna@openai:work"],
      ["x-request-id", "openai/gpt-6-luna"],
      ["request-id", "openai/gpt-6-luna"],
    ])("retries rejection (%s) with %s", async (header, fallback) => {
      await rejectCodexHost(
        "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.",
        header,
      );

      const result = await generateOpenAIImage("Draw with the configured ChatGPT model", {
        authStore: { version: 1, profiles: {} },
        cfg: codexImageFallbackConfig(fallback),
        count: 2,
      });

      expect(
        postJsonRequestMock.mock.calls.map(
          ([call]) => ((call as RequestCall).body as Record<string, unknown>).model,
        ),
      ).toEqual(["gpt-6-astra", "gpt-6-luna", "gpt-6-luna"]);
      expect(logInfoMock).toHaveBeenCalledWith(
        "codex image responses model unavailable: responsesModel=gpt-6-astra retryResponsesModel=gpt-6-luna",
      );
      expect(result.images.map((image) => image.buffer)).toEqual([
        Buffer.from("codex-image"),
        Buffer.from("codex-image"),
      ]);
    });

    it.each([
      "Invalid image size",
      "Unknown model",
      "The 'gpt-6-astra' model does not support image generation.",
    ])("does not retry an unrelated HTTP 400: %s", async (detail) => {
      await rejectCodexHost(detail);
      await expect(
        generateOpenAIImage("Draw an image", { cfg: configuredOpenAIFallback }),
      ).rejects.toThrow(detail);
      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves automatic dimensions for models that support them", async () => {
    const result = await generateOpenAIImage("Automatic dimensions", {
      model: "gpt-image-2.5-sunburst",
      size: "auto",
    });
    expect(jsonRequestCall().body).toMatchObject({ model: "gpt-image-2.5-sunburst", size: "auto" });
    expect(result.metadata).toBeUndefined();
  });

  it.each(["1024x624", "1025x1024", "3088x1024", "4096x2048", "2896x2896"])(
    "normalizes unsupported flexible-model dimensions %s",
    async (size) => {
      mockGeneratedPngResponse();

      const result = await generateOpenAIImage("Normalize unsupported image dimensions", {
        size,
      });

      const normalizedSize = (jsonRequestCall().body as { size: string }).size;
      expect(normalizedSize).not.toBe(size);
      expect(provider.capabilities.geometry?.sizes).toContain(normalizedSize);
      expect(result.metadata).toEqual({ requestedSize: size, normalizedSize });
    },
  );

  it.each([
    ["gpt-image-1", "2048x1152", "1536x1024"],
    ["gpt-image-1-mini", "2048x1152", "1536x1024"],
    ["gpt-image-1.5", "2048x1152", "1536x1024"],
    ["dall-e-2", "1536x1024", "1024x1024"],
    ["dall-e-2", "256x256", "256x256"],
    ["dall-e-2", "512x512", "512x512"],
    ["dall-e-2", "auto", "1024x1024"],
    ["dall-e-3", "1536x1024", "1792x1024"],
    ["dall-e-3", "1024x1536", "1024x1792"],
    ["dall-e-3", "1792x1024", "1792x1024"],
    ["dall-e-3", "auto", "1024x1024"],
  ])("normalizes native %s size %s to %s", async (model, size, expectedSize) => {
    const result = await generateOpenAIImage("A lighthouse", { model, size });
    expect(jsonRequestCall().body).toMatchObject({ model, size: expectedSize });
    expect(result.metadata).toEqual(
      size === expectedSize ? undefined : { requestedSize: size, normalizedSize: expectedSize },
    );
  });

  it.each([
    ["dall-e-2", { aspectRatio: "16:9" }, "256x256", false],
    ["dall-e-2", { size: "512x512" }, "512x512", false],
    ["dall-e-2", { size: "auto" }, "1024x1024", false],
    ["dall-e-3", { aspectRatio: "16:9" }, "1792x1024", false],
    ["dall-e-3", { aspectRatio: "9:16" }, "1024x1792", false],
    ["dall-e-3", { size: "auto" }, "1024x1024", false],
    ["gpt-image-1", { aspectRatio: "16:9" }, "1536x1024", false],
    ["gpt-image-1-mini", { aspectRatio: "16:9" }, "1536x1024", false],
    ["gpt-image-1.5", { aspectRatio: "16:9" }, "1536x1024", false],
    ["gpt-image-1.5", { aspectRatio: "9:16" }, "1024x1536", true],
  ] as const)(
    "normalizes custom-endpoint %s geometry %j to %s (edit=%s)",
    async (model, geometry, size, edit) => {
      const result = await generateImage(
        {
          cfg: openAIImageConfig({ baseUrl: "https://openai-compatible.example.com/v1" }),
          modelOverride: `openai/${model}`,
          prompt: "A lighthouse",
          ...geometry,
          ...(edit
            ? { inputImages: [{ buffer: Buffer.from("reference"), mimeType: "image/png" }] }
            : {}),
        },
        { getProvider: () => provider, listProviders: () => [provider] },
      );
      const request = edit ? multipartRequestCall() : jsonRequestCall();
      expect(request.url).toBe(
        `https://openai-compatible.example.com/v1/images/${edit ? "edits" : "generations"}`,
      );
      if (edit) {
        expect((request.body as FormData).get("size")).toBe(size);
      } else {
        expect(request.body).toMatchObject({ model, size });
      }
      expect(result.images[0]?.buffer).toEqual(Buffer.from("png-bytes"));
    },
  );

  it("preserves custom-endpoint model and geometry choices", async () => {
    const result = await generateOpenAIImage("Transparent custom image", {
      cfg: openAIImageConfig({ baseUrl: "https://openai-compatible.example.com/v1" }),
      size: "1024x624",
      outputFormat: "png",
      background: "transparent",
    });
    expect(jsonRequestCall().url).toBe(
      "https://openai-compatible.example.com/v1/images/generations",
    );
    expect(jsonRequestCall().body).toMatchObject({
      model: "gpt-image-2",
      size: "1024x624",
      background: "transparent",
    });
    expect(result.metadata).toBeUndefined();
  });

  it("falls back to the provider baseUrl when the model catalog is omitted", async () => {
    const cfg = {
      models: {
        providers: {
          openai: {
            baseUrl: "https://openai-compatible.example.com/v1",
          },
        },
      },
    } as unknown as OpenClawConfig;
    const result = await generateOpenAIImage("Create an image through a provider overlay", {
      cfg,
    });

    expect(httpConfigCall().baseUrl).toBe("https://openai-compatible.example.com/v1");
    expect(jsonRequestCall().url).toBe(
      "https://openai-compatible.example.com/v1/images/generations",
    );
    expect(result.images).toHaveLength(1);
  });

  it("routes transparent PNG generation to the alpha-capable model without compression", async () => {
    const result = await generateOpenAIImage("Transparent sticker", {
      outputFormat: "png",
      background: "transparent",
      providerOptions: { openai: { outputCompression: 60 } },
    });
    expect(jsonRequestCall().body).toEqual({
      model: "gpt-image-1.5",
      prompt: "Transparent sticker",
      n: 1,
      size: "1024x1024",
      output_format: "png",
      background: "transparent",
    });
    expect(result.model).toBe("gpt-image-1.5");
  });

  it("serializes multipart edits with reference names, geometry, output options, and SSRF policy", async () => {
    const result = await generateOpenAIImage("Edit as WebP", {
      model: "gpt-image-2-2026-04-21",
      count: 2,
      size: "864x1536",
      quality: "high",
      outputFormat: "webp",
      cfg: openAIImageConfig({ baseUrl: "http://127.0.0.1:44080/v1" }),
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      inputImages: [
        { buffer: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "reference.png" },
        { buffer: Buffer.from("jpeg-bytes"), mimeType: "image/jpeg" },
      ],
      providerOptions: {
        openai: {
          background: "transparent",
          moderation: "low",
          outputCompression: 75,
          user: "end-user-99",
        },
      },
    });
    const request = multipartRequestCall();
    expect(request).toMatchObject({
      url: "http://127.0.0.1:44080/v1/images/edits",
      allowPrivateNetwork: false,
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      dispatcherPolicy: undefined,
      fetchFn: fetch,
    });
    expect(request.headers?.has("Content-Type")).toBe(false);
    const form = request.body;
    expect(form).toBeInstanceOf(FormData);
    if (!(form instanceof FormData)) {
      throw new Error("Expected multipart edit");
    }
    expect(Object.fromEntries([...form].filter(([key]) => key !== "image[]"))).toEqual({
      model: "gpt-image-2-2026-04-21",
      prompt: "Edit as WebP",
      n: "2",
      size: "864x1536",
      quality: "high",
      output_format: "webp",
      background: "transparent",
      moderation: "low",
      output_compression: "75",
      user: "end-user-99",
    });
    expect(form.getAll("image[]")).toEqual([
      expect.objectContaining({ name: "reference.png", type: "image/png" }),
      expect.objectContaining({ name: "image-2.jpg", type: "image/jpeg" }),
    ]);
    expect(postJsonRequestMock).not.toHaveBeenCalled();
    expect(result.images[0]).toEqual({
      buffer: Buffer.from("png-bytes"),
      mimeType: "image/webp",
      fileName: "image-1.webp",
    });
  });

  it("uses native images when mixed subscription profiles resolve to an API key", async () => {
    resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "codex-api-key", mode: "api-key" });
    await generateOpenAIImage("Selected API key", { authStore: createMixedCodexAuthStore() });
    expect(resolveApiKeyForProviderMock).toHaveBeenCalledOnce();
    expect(jsonRequestCall().url).toBe("https://api.openai.com/v1/images/generations");
    expect(jsonRequestCall().headers?.get("authorization")).toBe("Bearer codex-api-key");
    expect(logInfoMock).not.toHaveBeenCalled();
  });

  it("forces explicit API-key config through native image auth", async () => {
    resolveApiKeyForProviderMock.mockImplementation(async (params?: AuthResolutionCall) =>
      params?.cfg?.models?.providers?.openai?.auth === "api-key"
        ? { apiKey: "configured-openai-key", mode: "api-key" }
        : { apiKey: "chatgpt-oauth-token", mode: "oauth" },
    );
    const authStore = createMixedOpenAIAuthStore();
    await generateOpenAIImage("Explicit API key", {
      cfg: openAIImageConfig({ apiKey: "sk-configured", baseUrl: "https://api.openai.com/v1" }),
      authStore,
    });
    expect(resolveApiKeyForProviderMock).toHaveBeenCalledOnce();
    expect(
      expectDefined(resolveApiKeyForProviderMock.mock.calls[0], "auth resolution call")[0],
    ).toMatchObject({
      provider: "openai",
      store: authStore,
      credentialPrecedence: "env-first",
      cfg: { models: { providers: { openai: { auth: "api-key" } } } },
    });
    expect(jsonRequestCall().url).toBe("https://api.openai.com/v1/images/generations");
    expect(jsonRequestCall().headers?.get("authorization")).toBe("Bearer configured-openai-key");
    expect(logInfoMock).not.toHaveBeenCalled();
  });

  it.each([
    ["https://myresource.openai.azure.com/v1", "configured-key", "api-key", "configured-key"],
    ["https://api.openai.com/v1", "configured-key", "authorization", "Bearer environment-key"],
    ["https://myresource.openai.azure.com/v1", undefined, "api-key", "environment-key"],
    ["https://myresource.openai.azure.com/v1", "", "api-key", "environment-key"],
  ] as const)(
    "selects image credentials for %s with apiKey %s",
    async (baseUrl, apiKey, header, expected) => {
      vi.stubEnv("OPENAI_API_KEY", "environment-key");
      const store = createCodexApiKeyAuthStore();
      const realAuth = await vi.importActual<
        typeof import("openclaw/plugin-sdk/provider-auth-runtime")
      >("openclaw/plugin-sdk/provider-auth-runtime");
      resolveApiKeyForProviderMock.mockImplementation((params) =>
        realAuth.resolveApiKeyForProvider({ ...params, provider: "openai", store }),
      );
      await generateOpenAIImage("Endpoint credentials", {
        cfg: openAIImageConfig({
          baseUrl,
          apiKey,
          auth: apiKey === undefined ? "api-key" : undefined,
        }),
        authStore: store,
      });
      expect(jsonRequestCall().headers?.get(header)).toBe(expected);
    },
  );

  it.each(["https://openai-compatible.example.test/v1", "https://api.openai.com/v1?proxy=1"])(
    "does not send subscription credentials to %s",
    async (baseUrl) => {
      mockCodexAuthOnly();
      await expect(
        generateOpenAIImage("Custom endpoint", { cfg: openAIImageConfig({ baseUrl }) }),
      ).rejects.toThrow("OpenAI API key missing");
      expect(postJsonRequestMock).not.toHaveBeenCalled();
      expect(postMultipartRequestMock).not.toHaveBeenCalled();
    },
  );

  it("propagates unexpected auth failures without making a request", async () => {
    resolveApiKeyForProviderMock.mockRejectedValue(new Error("Keychain unavailable"));
    await expect(generateOpenAIImage("Auth error")).rejects.toThrow("Keychain unavailable");
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  });

  it.each(["https://api.openai.com", "https://api.openai.com/v1"])(
    "keeps explicit OpenAI request settings on the native transport at %s",
    async (baseUrl) => {
      resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "openai-key", mode: "api-key" });
      await generateOpenAIImage("Explicit settings", {
        cfg: openAIImageConfig({
          baseUrl,
          api: "openai-responses",
          headers: { "X-Test-OpenAI": "direct" },
          request: { allowPrivateNetwork: true },
        }),
        authStore: createCodexOAuthAuthStore(),
      });
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledOnce();
      expect(httpConfigCall()).toMatchObject({
        api: "openai-responses",
        request: { allowPrivateNetwork: true },
      });
      expect(jsonRequestCall().url).toBe("https://api.openai.com/v1/images/generations");
      expect(jsonRequestCall().headers?.get("X-Test-OpenAI")).toBe("direct");
    },
  );

  it("uses Azure deployment-scoped JSON requests and its default timeout", async () => {
    await generateOpenAIImage("Transparent Azure sticker", {
      cfg: openAIImageConfig({ baseUrl: "https://myresource.openai.azure.com/openai/v1" }),
      outputFormat: "png",
      background: "transparent",
    });
    expect(jsonRequestCall()).toMatchObject({
      url: "https://myresource.openai.azure.com/openai/deployments/gpt-image-2/images/generations?api-version=2024-12-01-preview",
      timeoutMs: 600_000,
      body: {
        prompt: "Transparent Azure sticker",
        n: 1,
        size: "1024x1024",
        output_format: "png",
        background: "transparent",
      },
    });
    expect(jsonRequestCall().body).not.toHaveProperty("model");
    expect(jsonRequestCall().headers?.get("api-key")).toBe("openai-key");
    expect(jsonRequestCall().headers?.has("authorization")).toBe(false);
  });

  it("uses Azure deployment-scoped multipart requests with explicit version and timeout", async () => {
    vi.stubEnv("AZURE_OPENAI_API_VERSION", "2025-01-01");
    await generateOpenAIImage("Change background", {
      model: "gpt-image-2-1",
      timeoutMs: 123_456,
      cfg: openAIImageConfig({ baseUrl: "https://myresource.services.ai.azure.com/v1" }),
      inputImages: [
        { buffer: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "reference.png" },
      ],
    });
    const request = multipartRequestCall();
    expect(request).toMatchObject({
      url: "https://myresource.services.ai.azure.com/openai/deployments/gpt-image-2-1/images/edits?api-version=2025-01-01",
      timeoutMs: 123_456,
    });
    expect(request.headers?.get("api-key")).toBe("openai-key");
    if (!(request.body instanceof FormData)) {
      throw new Error("Expected multipart edit");
    }
    expect(request.body.has("model")).toBe(false);
    expect(request.body.get("prompt")).toBe("Change background");
    expect(request.body.get("size")).toBe("1024x1024");
  });

  describe("Codex Responses", () => {
    beforeEach(() => {
      mockCodexAuthOnly();
      mockCodexImageStream();
    });

    it("serializes reference-image requests and keeps returned formats across batches", async () => {
      const buffer = Buffer.from("89504e470d0a1a0a", "hex");
      mockCodexEvents([
        {
          type: "response.output_item.done",
          item: { ...imageItem(buffer.toString("base64")), revised_prompt: "revised prompt" },
        },
        {
          type: "response.completed",
          response: {
            usage: { total_tokens: 30 },
            tool_usage: { image_gen: { total_tokens: 30 } },
          },
        },
      ]);
      const result = await generateOpenAIImage("Use the reference", {
        authStore: { version: 1, profiles: {} },
        count: 12,
        size: "1024x1536",
        quality: "low",
        outputFormat: "jpeg",
        inputImages: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png" }],
        providerOptions: {
          openai: { background: "opaque", moderation: "low", outputCompression: 55 },
        },
      });
      expect(postJsonRequestMock).toHaveBeenCalledTimes(4);
      expect(jsonRequestCall()).toMatchObject({
        url: "https://chatgpt.com/backend-api/codex/responses",
        timeoutMs: 180_000,
        body: {
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "Use the reference" },
                {
                  type: "input_image",
                  image_url: "data:image/png;base64,cG5nLWJ5dGVz",
                  detail: "auto",
                },
              ],
            },
          ],
          instructions: "You are an image generation assistant.",
          stream: true,
          store: false,
          tools: [
            {
              type: "image_generation",
              model: "gpt-image-2",
              size: "1024x1536",
              quality: "low",
              output_format: "jpeg",
              background: "opaque",
              moderation: "low",
              output_compression: 55,
            },
          ],
          tool_choice: { type: "image_generation" },
        },
      });
      expect(jsonRequestCall().headers?.get("authorization")).toBe("Bearer codex-key");
      expect(result.images.map((image) => image.fileName)).toEqual([
        "image-1.png",
        "image-2.png",
        "image-3.png",
        "image-4.png",
      ]);
      expect(result.images[0]).toEqual({
        buffer,
        mimeType: "image/png",
        fileName: "image-1.png",
        revisedPrompt: "revised prompt",
      });
      expect(result.metadata?.responses).toEqual(
        Array.from({ length: 4 }, () => ({
          usage: { total_tokens: 30 },
          toolUsage: { image_gen: { total_tokens: 30 } },
        })),
      );
      expect(postMultipartRequestMock).not.toHaveBeenCalled();
    });

    it("honors configured transport overrides for transparent PNG requests", async () => {
      const result = await generateOpenAIImage("Transparent sticker", {
        cfg: openAIImageConfig({
          baseUrl: "http://127.0.0.1:44220/backend-api/codex",
          api: "openai-chatgpt-responses",
          request: { allowPrivateNetwork: true },
        }),
        authStore: createCodexOAuthAuthStore(),
        ssrfPolicy: { allowRfc2544BenchmarkRange: true },
        outputFormat: "png",
        providerOptions: { openai: { background: "transparent", outputCompression: 55 } },
      });
      expect(sanitizeConfiguredModelProviderRequestMock).toHaveBeenCalledWith({
        allowPrivateNetwork: true,
      });
      expect(jsonRequestCall()).toMatchObject({
        url: "http://127.0.0.1:44220/backend-api/codex/responses",
        allowPrivateNetwork: true,
        ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      });
      expect(jsonRequestCall().body).toHaveProperty("tools", [
        {
          type: "image_generation",
          model: "gpt-image-1.5",
          size: "1024x1024",
          output_format: "png",
          background: "transparent",
        },
      ]);
      expect(result.model).toBe("gpt-image-1.5");
    });

    it("canonicalizes a legacy Codex endpoint", async () => {
      await generateOpenAIImage("Legacy endpoint", {
        cfg: openAIImageConfig({
          baseUrl: "https://chatgpt.com/backend-api/codex/v1",
          api: "openai-chatgpt-responses",
        }),
        authStore: createMixedOpenAIAuthStore(),
      });
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledOnce();
      expect(httpConfigCall()).toMatchObject({
        baseUrl: "https://chatgpt.com/backend-api/codex",
        provider: "openai",
        api: "openai-chatgpt-responses",
        capability: "image",
      });
      expect(jsonRequestCall().url).toBe("https://chatgpt.com/backend-api/codex/responses");
    });

    it("sanitizes auth logs and truncates without splitting surrogate pairs", async () => {
      resolveApiKeyForProviderMock.mockResolvedValue({
        apiKey: "codex-key",
        mode: "oauth\nfake\u202eignored" as AuthResolutionResult["mode"],
      });
      await generateOpenAIImage("Safe logs", {
        model: `${"a".repeat(255)}😀tail`,
        authStore: createCodexOAuthAuthStore(),
      });
      expect(logInfoMock).toHaveBeenCalledWith(
        expect.stringContaining(
          `mode=oauth fakeignored transport=codex-responses requestedModel=${"a".repeat(255)}... responsesModel=`,
        ),
      );
    });

    it("uses completed image bytes and metadata instead of malformed interim data", async () => {
      mockCodexEvents([
        done(imageItem("not valid base64")),
        {
          type: "response.completed",
          response: {
            output: [{ ...imageItem(), revised_prompt: "completed prompt" }],
            usage: { input_tokens: 11, output_tokens: 22, total_tokens: 33 },
          },
        },
      ]);
      const result = await generateOpenAIImage("Completed image");
      expect(result.images).toEqual([
        {
          buffer: Buffer.from("codex-image"),
          mimeType: "image/png",
          fileName: "image-1.png",
          revisedPrompt: "completed prompt",
        },
      ]);
      expect(result.metadata).toEqual({
        responses: [
          {
            usage: { input_tokens: 11, output_tokens: 22, total_tokens: 33 },
            toolUsage: undefined,
          },
        ],
      });
    });

    it("parses multiline SSE without optional spaces and trims Unicode image whitespace", async () => {
      const event = JSON.stringify(done(imageItem("\u0085aGVsbG8=\u0085")));
      mockCodexRawStream(
        `data:${event.replace(',"item":', ',\ndata:"item":')}\n\ndata:${JSON.stringify(completed())}\n\n`,
      );
      expect((await generateOpenAIImage("Framed image")).images[0]?.buffer).toEqual(
        Buffer.from("hello"),
      );
    });

    it.each([
      [
        "authoritative failure after malformed interim data",
        [
          done(imageItem("invalid base64")),
          {
            type: "response.failed",
            response: { error: { code: "rate_limit_exceeded", message: "quota was exhausted" } },
          },
        ],
        /quota was exhausted/,
      ],
      [
        "incomplete turn",
        [
          {
            type: "response.incomplete",
            response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
          },
        ],
        /incomplete.*max_output_tokens/i,
      ],
      ["stream closed before completion", [done()], /closed before response\.completed/i],
    ] as const)("rejects %s", async (_name, events, error) => {
      mockCodexEvents(events);
      await expect(generateOpenAIImage("Rejected turn")).rejects.toThrow(error);
    });

    it.each([
      { status: "completed", result: null, error: /did not produce an image/i },
      {
        status: "failed",
        result: Buffer.from("failed-image").toString("base64"),
        error: /image call did not complete/i,
      },
    ])(
      "rejects authoritative $status output instead of using a stale interim image",
      async ({ status, result, error }) => {
        mockCodexEvents([
          done(imageItem(undefined, "completed")),
          completed([imageItem(result, status)]),
        ]);
        await expect(generateOpenAIImage("Authoritative output")).rejects.toThrow(error);
      },
    );

    it.each([
      ["invalid alphabet in completed output", [completed([imageItem("aGVs!bG8=")])]],
      ["noncanonical trailing bits in interim output", [done(imageItem("Zh==")), completed()]],
    ] as const)("rejects %s", async (_name, events) => {
      mockCodexEvents(events);
      await expect(generateOpenAIImage("Malformed image")).rejects.toThrow(
        "OpenAI Codex image generation returned malformed base64 image data",
      );
    });

    it("cancels oversized Codex OAuth image response streams", async () => {
      let canceled = false;
      let chunkSent = false;
      const release = vi.fn(async () => {});
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunkSent) {
            return;
          }
          chunkSent = true;
          controller.enqueue(new Uint8Array(64 * 1024 * 1024 + 1));
        },
        cancel() {
          canceled = true;
        },
      });
      postJsonRequestMock.mockResolvedValue({
        response: new Response(stream),
        release,
      });

      await expect(
        generateOpenAIImage("Draw an oversized Codex lighthouse", {
          authStore: createCodexOAuthAuthStore(),
        }),
      ).rejects.toThrow("OpenAI Codex image generation response exceeded size limit");
      expect(canceled).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it("refreshes the same OAuth profile once and retries after a Codex 401 token_invalidated", async () => {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      resolveApiKeyForProviderMock.mockImplementation(async (params?: AuthResolutionCall) =>
        params?.forceRefresh
          ? {
              apiKey: "fresh-codex-key",
              mode: "oauth",
              profileId: "openai:default",
              source: "profile:openai:default",
            }
          : {
              apiKey: "stale-codex-key",
              mode: "oauth",
              profileId: "openai:default",
              source: "profile:openai:default",
            },
      );
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(
            JSON.stringify({
              error: { code: "token_invalidated", message: "Token was invalidated." },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
          "OpenAI Codex image generation failed",
        ),
      );

      const result = await generateOpenAIImage("Refresh once");

      expect(result.images[0]?.buffer).toEqual(Buffer.from("codex-image"));
      expect(postJsonRequestMock).toHaveBeenCalledTimes(2);
      expect(jsonRequestCall(0).headers?.get("authorization")).toBe("Bearer stale-codex-key");
      expect(jsonRequestCall(1).headers?.get("authorization")).toBe("Bearer fresh-codex-key");
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledTimes(2);
      expect(resolveApiKeyForProviderMock.mock.calls[1]?.[0]).toMatchObject({
        provider: "openai",
        capability: "image-generation",
        profileId: "openai:default",
        forceRefresh: true,
        lockedProfile: true,
      });
    });

    it("keeps completed batch images when only the second request loses its token", async () => {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      resolveApiKeyForProviderMock.mockImplementation(async (params?: AuthResolutionCall) =>
        params?.forceRefresh
          ? {
              apiKey: "fresh-codex-key",
              mode: "oauth",
              profileId: "openai:default",
              source: "profile:openai:default",
            }
          : {
              apiKey: "stale-codex-key",
              mode: "oauth",
              profileId: "openai:default",
              source: "profile:openai:default",
            },
      );
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(async () => {});
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(
            JSON.stringify({
              error: { code: "token_invalidated", message: "Token was invalidated." },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
          "OpenAI Codex image generation failed",
        ),
      );

      const result = await generateOpenAIImage("Batch with one rejected token", { count: 2 });

      expect(result.images).toHaveLength(2);
      expect(postJsonRequestMock).toHaveBeenCalledTimes(3);
      expect(jsonRequestCall(0).headers?.get("authorization")).toBe("Bearer stale-codex-key");
      expect(jsonRequestCall(1).headers?.get("authorization")).toBe("Bearer stale-codex-key");
      expect(jsonRequestCall(2).headers?.get("authorization")).toBe("Bearer fresh-codex-key");
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledTimes(2);
    });

    it("reports the original 401 when the profile refresh fails", async () => {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      resolveApiKeyForProviderMock.mockImplementation(async (params?: AuthResolutionCall) => {
        if (params?.forceRefresh) {
          throw new Error("refresh rejected");
        }
        return {
          apiKey: "stale-codex-key",
          mode: "oauth",
          profileId: "openai:default",
          source: "profile:openai:default",
        };
      });
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(
            JSON.stringify({
              error: { code: "token_invalidated", message: "Token was invalidated." },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
          "OpenAI Codex image generation failed",
        ),
      );

      await expect(generateOpenAIImage("Refresh fails")).rejects.toThrow("Token was invalidated.");

      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledTimes(2);
    });

    it("surfaces cancellation during the forced refresh instead of the original 401", async () => {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      const controller = new AbortController();
      resolveApiKeyForProviderMock.mockImplementation(async (params?: AuthResolutionCall) => {
        if (params?.forceRefresh) {
          controller.abort();
          throw new Error("refresh interrupted");
        }
        return {
          apiKey: "stale-codex-key",
          mode: "oauth",
          profileId: "openai:default",
          source: "profile:openai:default",
        };
      });
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(
            JSON.stringify({
              error: { code: "token_invalidated", message: "Token was invalidated." },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
          "OpenAI Codex image generation failed",
        ),
      );

      await expect(
        generateOpenAIImage("Cancel during refresh", { signal: controller.signal }),
      ).rejects.toThrow(/abort/i);

      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
      expect(resolveApiKeyForProviderMock.mock.calls[1]?.[0]).toMatchObject({
        profileId: "openai:default",
        forceRefresh: true,
        lockedProfile: true,
        signal: controller.signal,
      });
    });

    it("does not refresh or retry a Codex 401 without a token_invalidated error", async () => {
      const { assertOkOrThrowHttpError } = await vi.importActual<ProviderHttp>(
        "openclaw/plugin-sdk/provider-http",
      );
      resolveApiKeyForProviderMock.mockResolvedValue({
        apiKey: "codex-key",
        mode: "oauth",
        profileId: "openai:default",
        source: "profile:openai:default",
      });
      assertOkOrThrowHttpErrorMock.mockImplementationOnce(() =>
        assertOkOrThrowHttpError(
          new Response(
            JSON.stringify({ error: { code: "missing_scopes", message: "Missing scopes" } }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
          "OpenAI Codex image generation failed",
        ),
      );

      await expect(generateOpenAIImage("No refresh")).rejects.toThrow("Missing scopes");

      expect(postJsonRequestMock).toHaveBeenCalledTimes(1);
      expect(resolveApiKeyForProviderMock).toHaveBeenCalledTimes(1);
    });

    it("rejects streams exceeding the SSE event limit", async () => {
      mockCodexEvents(
        Array.from({ length: 513 }, (_, index) => ({
          type: "response.output_text.delta",
          delta: String(index),
        })),
      );
      await expect(generateOpenAIImage("Noisy stream")).rejects.toThrow(
        "OpenAI Codex image generation response exceeded event limit",
      );
    });
  });
});
