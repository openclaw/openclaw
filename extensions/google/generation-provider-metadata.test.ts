import { beforeEach, describe, expect, it, vi } from "vitest";

const isProviderApiKeyConfiguredAsyncMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth")>()),
  isProviderApiKeyConfiguredAsync: isProviderApiKeyConfiguredAsyncMock,
}));

import {
  createGoogleImageGenerationProviderMetadata,
  createGoogleMusicGenerationProviderMetadata,
  createGoogleVideoGenerationProviderMetadata,
} from "./generation-provider-metadata.js";

describe("Google generation provider metadata", () => {
  beforeEach(() => {
    isProviderApiKeyConfiguredAsyncMock.mockClear();
  });

  it.each([
    ["image-generation", createGoogleImageGenerationProviderMetadata],
    ["music-generation", createGoogleMusicGenerationProviderMetadata],
    ["video-generation", createGoogleVideoGenerationProviderMetadata],
  ] as const)("checks availability for %s credentials", async (capability, createMetadata) => {
    const ctx = { cfg: {}, agentDir: "/agent-dir" };

    await expect(createMetadata().isConfiguredAsync?.(ctx)).resolves.toBe(true);

    expect(isProviderApiKeyConfiguredAsyncMock).toHaveBeenCalledExactlyOnceWith({
      ...ctx,
      provider: "google",
      capability,
    });
  });
});
