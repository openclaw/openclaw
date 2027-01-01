import { registerProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const transform = () =>
    vi.fn<
      (request: unknown, onPayload: (payload: unknown) => unknown) => Promise<{ text: string }>
    >();
  return { describeImage: transform(), describeImages: transform() };
});

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  describeImageWithModelPayloadTransform: mocks.describeImage,
  describeImagesWithModelPayloadTransform: mocks.describeImages,
}));

import plugin from "./index.js";

describe.each(["describeImage", "describeImages"] as const)("opencode %s", (method) => {
  beforeEach(() => {
    mocks[method].mockReset();
  });
  async function applyImagePayloadTransform(payload: Record<string, unknown>): Promise<void> {
    mocks[method].mockImplementationOnce(async (_request, onPayload) => {
      await onPayload(payload);
      return { text: "ok" };
    });
    const { mediaProviders } = await registerProviderPlugin({
      plugin,
      id: "opencode",
      name: "OpenCode Zen Provider",
    });
    const mediaProvider = mediaProviders.find((provider) => provider.id === "opencode");
    if (!mediaProvider) {
      throw new Error("OpenCode media understanding provider registration missing");
    }
    await mediaProvider[method]?.({} as never);
    expect(mocks[method]).toHaveBeenCalledOnce();
  }

  it.each(["none", { effort: "none" }])(
    "strips disabled Responses reasoning %j",
    async (reasoning) => {
      const payload = {
        reasoning,
        include: ["reasoning.encrypted_content"],
        store: false,
      };

      await applyImagePayloadTransform(payload);

      expect(JSON.stringify(payload)).toBe(
        '{"include":["reasoning.encrypted_content"],"store":false}',
      );
    },
  );

  it("keeps supported Responses reasoning payloads", async () => {
    const payload = {
      reasoning: { effort: "low" },
      store: false,
    };

    await applyImagePayloadTransform(payload);

    expect(payload).toEqual({
      reasoning: { effort: "low" },
      store: false,
    });
  });
});
