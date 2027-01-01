import {
  resolveInlineImageJsonResponseMaxBytes,
  type ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
import { resolveGeneratedImageDownloadMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import * as providerAuth from "openclaw/plugin-sdk/provider-auth-runtime";
import * as providerHttp from "openclaw/plugin-sdk/provider-http";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import { buildMinimaxImageGenerationProvider } from "./image-generation-provider.js";

installPinnedHostnameTestHooks();

function config(provider: string, baseUrl: string, apiKey?: string) {
  return createModelProviderConfig({ [provider]: { baseUrl, models: [], apiKey } });
}

function generateImage(
  overrides: Partial<ImageGenerationRequest> = {},
  payload: unknown = {
    data: { image_base64: [Buffer.from("png-data").toString("base64")] },
    base_resp: { status_code: 0 },
  },
) {
  vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
    apiKey: "minimax-test-key",
    source: "env",
    mode: "api-key",
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));
  const request = {
    provider: "minimax",
    model: "image-01",
    prompt: "draw a cat",
    cfg: {},
    ...overrides,
  };
  return buildMinimaxImageGenerationProvider(request.provider).generateImage(request);
}

describe("minimax image-generation provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MINIMAX_API_HOST", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("advertises minimax-portal image generation using its own config-only credential", async () => {
    const provider = buildMinimaxImageGenerationProvider("minimax-portal");
    const cfg = config("minimax-portal", "https://api.minimax.io/v1", "config-only-key");
    expect(await provider.isConfiguredAsync?.({ cfg })).toBe(true);
  });

  it.each([
    [
      { data: { image_base64: ["not-base64!"] }, base_resp: { status_code: 0 } },
      "MiniMax image generation returned malformed image base64",
    ],
    [
      { base_resp: { status_code: 1000, status_msg: "rpc timeout: timeout=1m0s" } },
      "MiniMax image generation API error (1000): rpc timeout: timeout=1m0s",
    ],
    [
      { data: [{ error: { code: "1027", message: "output image failed content safety check" } }] },
      "MiniMax image generation returned no images: 1027: output image failed content safety check",
    ],
  ] as const)("rejects invalid image response %j", async (payload, message) => {
    await expect(generateImage({}, payload)).rejects.toThrow(message);
  });

  it("passes SSRF and portal request policy to the provider HTTP helper", async () => {
    const postJsonResponse = vi.spyOn(providerHttp, "postJsonResponse");
    await generateImage({
      provider: "minimax-portal",
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      cfg: createModelProviderConfig({
        ...config("minimax", "https://wrong.example/anthropic").models.providers,
        "minimax-portal": {
          baseUrl: "https://api.minimaxi.com/anthropic",
          models: [],
          request: {
            allowPrivateNetwork: true,
            headers: { "X-MiniMax-Image-Policy": "enabled" },
          },
        },
      }),
    });
    expect(postJsonResponse).toHaveBeenCalledOnce();
    const request = postJsonResponse.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      url: "https://api.minimaxi.com/v1/image_generation",
      allowPrivateNetwork: true,
    });
    expect(request?.body).toEqual({
      model: "image-01",
      prompt: "draw a cat",
      response_format: "base64",
      n: 1,
    });
    expect(request?.ssrfPolicy).toEqual({ allowRfc2544BenchmarkRange: true });
    expect(new Headers(request?.headers).get("x-minimax-image-policy")).toBe("enabled");
  });

  it.each([
    ["minimax", "http://127.0.0.1:8080/anthropic", "", "api.minimax.io"],
    ["minimax", "", "https://api.minimaxi.com/anthropic", "api.minimaxi.com"],
    ["minimax-portal", "api.minimaxi.com/anthropic", "", "api.minimaxi.com"],
  ])("resolves image region for %s config=%s env=%s", async (provider, baseUrl, env, host) => {
    vi.stubEnv("MINIMAX_API_HOST", env);
    await generateImage({ provider, cfg: config(provider, baseUrl) });
    expect(fetch).toHaveBeenCalledWith(
      `https://${host}/v1/image_generation`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it.each([
    ["image-01", undefined, 900_000, undefined],
    ["MiniMax-H3-Image", undefined, 900_000, 900_000],
    ["MiniMax-H3-Image", undefined, undefined, 52_000],
    ["MiniMax-H3-Image-Highspeed", 5_000, 900_000, 5_000],
  ] as const)(
    "passes the timeout for %s with per-call budget %s and request setting %s",
    async (model, timeoutMs, request, expectedMs) => {
      const key = "plugin.minimax.h3-image-generation";
      setRuntimeConfigSnapshot({ timeouts: { [key]: 52_000 } });
      onTestFinished(clearRuntimeConfigSnapshot);
      const post = vi.spyOn(providerHttp, "postJsonResponse");
      const timeouts: Record<string, number> =
        request === undefined ? { "plugin.unrelated": 1_000 } : { [key]: request };
      await generateImage(
        { model, timeoutMs, cfg: { timeouts } },
        model === "image-01"
          ? undefined
          : { data: [{ b64_json: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64") }] },
      );
      expect(post.mock.calls[0]?.[0].timeoutMs).toBe(expectedMs);
    },
  );

  it("advertises H3 per-model capabilities without changing image-01 defaults", () => {
    const provider = buildMinimaxImageGenerationProvider();
    expect(provider.defaultModel).toBe("image-01");
    expect(provider.capabilities).toEqual({
      generate: {
        maxCount: 9,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: false,
      },
      edit: {
        enabled: true,
        maxCount: 9,
        maxInputImages: 1,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: false,
      },
      geometry: {
        aspectRatios: ["1:1", "16:9", "4:3", "3:2", "2:3", "3:4", "9:16", "21:9"],
        resolutions: [],
      },
    });
    for (const model of ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"]) {
      expect(provider.capabilitiesByModel?.[model]).toEqual({
        generate: {
          maxCount: 10,
          supportsSize: true,
          supportsAspectRatio: true,
          supportsResolution: true,
        },
        edit: {
          enabled: true,
          maxCount: 10,
          maxInputImages: 16,
          supportsSize: true,
          supportsAspectRatio: true,
          supportsResolution: true,
        },
        geometry: {
          aspectRatios: [],
          resolutions: ["1K", "2K", "4K"],
        },
        output: {
          formats: ["png", "jpeg", "webp"],
        },
      });
    }
  });

  it.each([
    [
      "generate with ratio + resolution",
      "/v1/images/generations",
      "MiniMax-H3-Image",
      { aspectRatio: "16:9", resolution: "2K" as const },
      { n: 1, aspect_ratio: "16:9", area: "2K" },
    ],
    [
      "generate with explicit size + webp",
      "/v1/images/generations",
      "MiniMax-H3-Image",
      { size: "2720x1536", outputFormat: "webp" as const },
      { n: 1, size: "2720x1536", output_format: "webp" },
    ],
    [
      "generate with n=10 at 2K jpeg and size=auto",
      "/v1/images/generations",
      "MiniMax-H3-Image-Highspeed",
      {
        count: 10,
        size: "auto",
        aspectRatio: "16:9",
        resolution: "2K" as const,
        outputFormat: "jpeg" as const,
      },
      { n: 10, size: "auto", aspect_ratio: "16:9", area: "2K", output_format: "jpeg" },
    ],
    [
      "edit with explicit size + png",
      "/v1/images/edits",
      "MiniMax-H3-Image",
      {
        size: "2720x1536",
        outputFormat: "png" as const,
        inputImages: [{ buffer: Buffer.from("ref"), mimeType: "image/png" }],
      },
      {
        n: 1,
        size: "2720x1536",
        output_format: "png",
        images: [{ image_url: `data:image/png;base64,${Buffer.from("ref").toString("base64")}` }],
      },
    ],
  ])(
    "routes H3 %s requests to the Images API",
    async (_mode, path, model, overrides, expectedFields) => {
      const postJsonResponse = vi.spyOn(providerHttp, "postJsonResponse");
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
      const result = await generateImage(
        { model, ...overrides },
        { data: [{ b64_json: jpeg.toString("base64") }, { error: { code: "1027" } }] },
      );
      expect(result.images).toEqual([
        { buffer: jpeg, mimeType: "image/jpeg", fileName: "image-1.jpg" },
      ]);
      expect(postJsonResponse).toHaveBeenCalledOnce();
      expect(postJsonResponse.mock.calls[0]?.[0]).toMatchObject({
        url: `https://api.minimax.io${path}`,
        timeoutMs: 610_000,
        body: {
          model,
          prompt: "draw a cat",
          response_format: "b64_json",
          ...expectedFields,
        },
        readOptions: {
          maxBytes: resolveInlineImageJsonResponseMaxBytes(
            10,
            resolveGeneratedImageDownloadMaxBytes({}),
          ),
        },
      });
    },
  );

  it.each([
    [
      "explicit size with resolution",
      { size: "2048x1024", resolution: "2K" as const },
      "cannot be combined with aspectRatio or resolution",
    ],
    [
      "explicit size with aspectRatio",
      { size: "2048x1024", aspectRatio: "2:1" },
      "cannot be combined with aspectRatio or resolution",
    ],
    ["size below pixel minimum", { size: "512x512" }, "must be between 655360 and 20000000 pixels"],
    [
      "size above pixel maximum",
      { size: "5000x5000" },
      "must be between 655360 and 20000000 pixels",
    ],
    ["size exceeding 3:1 ratio", { size: "4000x1000" }, "aspect ratio between 1:3 and 3:1"],
    ["non-canonical size", { size: "01024x1024" }, "canonical WIDTHxHEIGHT"],
    ["aspectRatio out of 1:3..3:1", { aspectRatio: "4:1" }, "within 1:3..3:1"],
    ["aspectRatio term > 300", { aspectRatio: "301:200" }, "integers 1..300"],
    ["decimal aspectRatio", { aspectRatio: "2.35:1" }, 'must be "auto" or integer X:Y'],
    ["blank prompt", { prompt: "   " }, "prompt must contain 1–32000 characters"],
    [
      "count > 10",
      { count: 11, resolution: "1K" as const },
      "count must be an integer from 1 to 10",
    ],
    [
      "aggregate pixels exceeded for default 4K jpeg (n=5)",
      { count: 5 },
      "exceeds 80,000,000 aggregate pixels for jpeg",
    ],
    [
      "aggregate pixels exceeded for 4K png (n=2)",
      { count: 2, resolution: "4K" as const, outputFormat: "png" as const },
      "exceeds 20,000,000 aggregate pixels for png",
    ],
    [
      "more than 16 reference images",
      {
        inputImages: Array.from({ length: 17 }, () => ({
          buffer: Buffer.from("ref"),
          mimeType: "image/png",
        })),
      },
      "supports at most 16 reference images",
    ],
  ] as const)(
    "rejects invalid H3 request (%s) before dispatch",
    async (_label, overrides, error) => {
      await expect(generateImage({ model: "MiniMax-H3-Image", ...overrides })).rejects.toThrow(
        error,
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
