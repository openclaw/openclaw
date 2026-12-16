import { postJsonRequest } from "openclaw/plugin-sdk/provider-http";
import { expect, it, vi } from "vitest";
import { createLazyXaiSpeechProvider } from "./lazy-capability-provider-factories.js";

vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/speech.generated.js")>()),
  XAI_SPEECH_DEFAULTS: { voice: "sal" },
}));

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  postJsonRequest: vi.fn(async () => ({
    response: new Response("audio-bytes", { headers: { "content-type": "audio/mpeg" } }),
    release: vi.fn(),
  })),
}));

it("uses a different generated voice in lazy metadata and direct synthesis", async () => {
  const provider = createLazyXaiSpeechProvider({
    isProviderAuthProfileConfigured: () => false,
    isProviderAuthProfileConfiguredAsync: async () => false,
  });
  const context = { cfg: {}, timeoutMs: 5_000 };
  expect(provider.resolveConfig?.({ ...context, rawConfig: {} })?.voiceId).toBe("sal");
  expect(
    provider.resolveTalkConfig?.({ ...context, baseTtsConfig: {}, talkProviderConfig: {} })
      ?.voiceId,
  ).toBe("sal");
  expect(provider.voices).toEqual(["ara", "eve", "leo", "rex", "sal"]);

  await provider.synthesizeTelephony?.({
    ...context,
    text: "hello",
    providerConfig: { apiKey: "xai-key", baseUrl: "https://api.x.ai/v1" },
  });
  expect(vi.mocked(postJsonRequest).mock.calls[0]?.[0].body).toEqual({
    text: "hello",
    voice_id: "sal",
    language: "en",
    output_format: { codec: "pcm" },
  });
});
