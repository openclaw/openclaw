import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as providerHttp from "../plugin-sdk/provider-http.js";
import { createCapturedPluginRegistration } from "../plugins/captured-registration.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { requireRegisteredProvider } from "../test-utils/plugin-registration.js";
import type { VideoGenerationProvider } from "./provider-types.js";
import { generateVideo } from "./runtime.js";

let provider: VideoGenerationProvider;
const imageUrl = "https://example.com/ending.png";

beforeAll(async () => {
  const captured = createCapturedPluginRegistration();
  const plugin = await loadBundledPluginFacade<{
    default: { register: (api: typeof captured.api) => void };
  }>({ pluginId: "runway", artifactBasename: "index.js" });
  plugin.default.register(captured.api);
  provider = requireRegisteredProvider(captured.videoGenerationProviders, "runway");
});

afterEach(() => vi.restoreAllMocks());

function run(role?: string) {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
  return generateVideo(
    {
      cfg: {
        agents: { defaults: { mediaModels: { video: "runway/gen4.5" } } },
        models: {
          providers: {
            runway: {
              baseUrl: "https://api.dev.runwayml.com",
              apiKey: "synthetic-runway-key",
              models: [],
            },
          },
        },
      },
      prompt: "Finish at the supplied image",
      inputImages: [{ url: imageUrl, role }],
    },
    {
      getProvider: () => provider,
      listProviders: () => [provider],
      getProviderEnvVars: () => [],
      log: { debug: () => {}, warn: () => {} },
    },
  );
}

function captureSubmission() {
  return vi.spyOn(providerHttp, "postJsonResponse").mockImplementation(async (request) => {
    throw new Error(`Captured Runway submission: ${JSON.stringify(request.body)}`);
  });
}

it("refuses a Runway last frame before submitting a paid generation", async () => {
  const submit = captureSubmission();
  await expect(run("last_frame")).rejects.toThrow(/does not support.*last_frame/u);
  expect(submit).not.toHaveBeenCalled();
});

it.each([undefined, "first_frame"])("preserves Runway image input with role %s", async (role) => {
  const submit = captureSubmission();
  await expect(run(role)).rejects.toThrow("Captured Runway submission");
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      url: "https://api.dev.runwayml.com/v1/image_to_video",
      body: expect.objectContaining({ model: "gen4.5", promptImage: imageUrl }),
    }),
  );
});
