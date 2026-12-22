import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as providerHttp from "../plugin-sdk/provider-http.js";
import { createCapturedPluginRegistration } from "../plugins/captured-registration.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { requireRegisteredProvider } from "../test-utils/plugin-registration.js";
import type { VideoGenerationProvider } from "./provider-types.js";
import { generateVideo } from "./runtime.js";

const imageUrl = "https://example.com/ending.png";
const prompt = "Finish at the supplied image";

describe.each([
  {
    id: "runway",
    model: "gen4.5",
    imageBody: { promptImage: imageUrl },
  },
  {
    id: "byteplus",
    model: "seedance-1-0-pro-250528",
    imageBody: {
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: imageUrl }, role: "first_frame" },
      ],
    },
  },
  {
    id: "together",
    model: "Wan-AI/wan2.7-i2v",
    imageBody: { media: { frame_images: [{ input_image: imageUrl, frame: "first" }] } },
  },
])("$id frame roles", ({ id, model, imageBody }) => {
  let provider: VideoGenerationProvider;

  beforeAll(async () => {
    const captured = createCapturedPluginRegistration();
    const plugin = await loadBundledPluginFacade<{
      default: { register: (api: typeof captured.api) => void };
    }>({ pluginId: id, artifactBasename: "index.js" });
    plugin.default.register(captured.api);
    provider = requireRegisteredProvider(captured.videoGenerationProviders, id);
  });

  afterEach(() => vi.restoreAllMocks());

  function run(role?: string) {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    return generateVideo(
      {
        cfg: {
          agents: { defaults: { mediaModels: { video: `${id}/${model}` } } },
          models: {
            providers: { [id]: { baseUrl: "", apiKey: `synthetic-${id}-key`, models: [] } },
          },
        },
        prompt,
        inputImages: [{ url: imageUrl, role }],
      },
      {
        getProvider: (providerId) => (providerId === id ? provider : undefined),
        listProviders: () => [provider],
        getProviderEnvVars: () => [],
        log: { debug: () => {}, warn: () => {} },
      },
    );
  }

  function captureSubmission() {
    return vi.spyOn(providerHttp, "postJsonResponse").mockImplementation(async (request) => {
      throw new Error(
        `Captured ${id} submission: ${JSON.stringify({ url: request.url, body: request.body })}`,
      );
    });
  }

  it("refuses a last frame before submitting a paid generation", async () => {
    const submit = captureSubmission();
    await expect(run("last_frame")).rejects.toThrow(/does not support reference image inputs/u);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([undefined, "first_frame"])("preserves image input with role %s", async (role) => {
    const submit = captureSubmission();
    await expect(run(role)).rejects.toThrow(`Captured ${id} submission`);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: expect.objectContaining({ model, ...imageBody }) }),
    );
  });
});
