import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { assert, expect, it, vi } from "vitest";
import plugin from "./index.js";

const imageSdk = vi.hoisted(() => ({
  loaded: vi.fn(),
  entered: Promise.withResolvers<void>(),
  hold: undefined as Promise<void> | undefined,
}));
vi.mock("openclaw/plugin-sdk/image-generation", async (importOriginal) => {
  imageSdk.loaded();
  imageSdk.entered.resolve();
  await imageSdk.hold;
  return importOriginal<typeof import("openclaw/plugin-sdk/image-generation")>();
});

it("keeps registration synchronous and charges cold image loading to each caller's budget", async () => {
  const captured = createCapturedPluginRegistration();
  plugin.register?.(captured.api);
  const provider = captured.imageGenerationProviders.find((entry) => entry.id === "clawrouter");
  assert(provider);
  expect(provider.models).toEqual([]);
  expect(provider.defaultTimeoutMs).toBeUndefined();
  expect(Object.keys(provider.capabilitiesByModel ?? {}).toSorted()).toEqual([
    "google/gemini-3-pro-image",
    "google/gemini-3.1-flash-image",
    "minimax/MiniMax-H3-Image",
    "minimax/MiniMax-H3-Image-Highspeed",
  ]);
  expect(
    captured.modelCatalogProviders.find((entry) => entry.kinds.includes("image_generation")),
  ).toMatchObject({ provider: "clawrouter", liveCatalog: expect.any(Function) });

  const request = {
    provider: "clawrouter",
    cfg: {},
    prompt: "a square",
    model: "openai/gpt-image-2.5-flare",
    timeoutMs: 60_000,
  };
  const abort = new Error("caller cancelled before loading");
  await expect(
    provider.generateImage({ ...request, signal: AbortSignal.abort(abort) }),
  ).rejects.toBe(abort);
  expect(imageSdk.loaded).not.toHaveBeenCalled();

  const release = Promise.withResolvers<void>();
  imageSdk.hold = release.promise;
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected image request"));
  const clock = vi.spyOn(performance, "now");
  const runtimeDeps = {
    getProvider: (id?: string) => (id === "clawrouter" ? provider : undefined),
    listProviders: () => [provider],
    log: { warn() {} },
  };
  const cases = [
    ["openai/gpt-image-2.5-flare", 60_000, "image generation timed out after 60000ms"],
    ["google/gemini-3-pro-image", 60_000, "Google images timed out after 60000ms"],
    ["minimax/MiniMax-H3-Image", 60_000, "MiniMax H3 images timed out after 60000ms"],
    ["openai/gpt-image-2.5-flare", undefined, "image generation timed out after 180000ms"],
    ["google/gemini-3-pro-image", undefined, "Google images timed out after 180000ms"],
    ["minimax/MiniMax-H3-Image", undefined, "MiniMax H3 images timed out after 610000ms"],
  ] as const;
  try {
    const start = performance.now();
    clock.mockReturnValue(start);
    const requests = Promise.allSettled(
      cases.map(([model, timeoutMs]) =>
        generateImage(
          {
            cfg: {},
            prompt: "a square",
            modelOverride: `clawrouter/${model}`,
            autoProviderFallback: false,
            ...(timeoutMs ? { timeoutMs } : {}),
          },
          runtimeDeps,
        ),
      ),
    );
    await imageSdk.entered.promise;
    clock.mockReturnValue(start + 610_001);
    release.resolve();
    const reasons = (await requests).map((o) =>
      o.status === "rejected" ? String(o.reason) : "ok",
    );
    expect(reasons).toEqual(
      cases.map((entry) => expect.stringContaining(`ClawRouter ${entry[2]}`)),
    );
    expect(imageSdk.loaded).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    clock.mockRestore();
    fetchSpy.mockRestore();
  }
});
