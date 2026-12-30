import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import {
  createCapturedPluginRegistration,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { postJsonRequestMock: post } = getProviderHttpMocks();
installProviderHttpMockCleanup();
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

const imageKey = "plugin.xai.image-generation";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);
const model = "grok-imagine-image";
let providers: Record<"registered" | "eager", ImageGenerationProvider>;
beforeAll(async () => {
  const { default: plugin } = await import("./index.js");
  const captured = createCapturedPluginRegistration({ id: "xai" });
  plugin.register(captured.api);
  const { buildXaiImageGenerationProvider } = await import("./image-generation-provider.js");
  providers = {
    registered: requireRegisteredProvider(captured.imageGenerationProviders, "xai"),
    eager: buildXaiImageGenerationProvider(),
  };
});

type Budget = {
  request?: number | "unrelated";
  installed?: number;
  saved?: number;
  explicit?: number;
};
const cases: [string, "generate" | "edit", Budget, number][] = [
  ["built-in default", "generate", {}, 600_000],
  ["shorter request map", "generate", { request: 30_000 }, 30_000],
  ["longer request map", "edit", { request: 720_000, installed: 5_000 }, 720_000],
  ["shorter saved limit", "edit", { request: 700_000, saved: 12_000 }, 12_000],
  ["longer saved limit", "generate", { request: 5_000, saved: 120_000 }, 120_000],
  [
    "shorter explicit limit",
    "generate",
    { request: 700_000, saved: 120_000, explicit: 10_000 },
    10_000,
  ],
  ["longer explicit limit", "edit", { request: 5_000, saved: 12_000, explicit: 150_000 }, 150_000],
  ["installed limit without request map", "edit", { installed: 45_000 }, 45_000],
  [
    "installed limit with unrelated request key",
    "generate",
    { request: "unrelated", installed: 45_000 },
    45_000,
  ],
  ["installed limit with invalid request value", "edit", { request: 0, installed: 45_000 }, 45_000],
];

describe.each(["registered", "eager"] as const)("%s xAI image provider", (route) => {
  it.each(cases)(
    "uses the %s for %s",
    async (_name, mode, { request, installed, saved, explicit }, expected) => {
      const timeouts: Record<string, number> | undefined =
        request === "unrelated"
          ? { "plugin.xai.video-generation": 9_000 }
          : request === undefined
            ? undefined
            : { [imageKey]: request };
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      setRuntimeConfigSnapshot(
        installed === undefined ? {} : { timeouts: { [imageKey]: installed } },
      );
      post.mockResolvedValue({
        response: Response.json({ data: [{ b64_json: jpeg.toString("base64") }] }),
        release: async () => {},
      });
      const provider = providers[route];
      const result = await generateImage(
        {
          cfg: {
            timeouts,
            agents: {
              defaults: { mediaModels: { image: { primary: `xai/${model}`, timeoutMs: saved } } },
            },
          },
          prompt: "a lighthouse",
          timeoutMs: explicit,
          ...(mode === "edit" ? { inputImages: [{ buffer: jpeg, mimeType: "image/jpeg" }] } : {}),
        },
        {
          getProvider: () => provider,
          listProviders: () => [provider],
          getProviderEnvVars: () => [],
        },
      );
      expect(result.images.map((image) => image.buffer)).toEqual([jpeg]);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({
          url: `https://api.x.ai/v1/images/${mode === "edit" ? "edits" : "generations"}`,
          timeoutMs: expected,
        }),
      );
    },
  );
});
