import { postJsonRequest } from "openclaw/plugin-sdk/provider-http";
import { afterEach, expect, it, vi } from "vitest";
import { createLazyXaiSpeechProvider } from "./lazy-capability-provider-factories.js";

const profileLanguage = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    XAI_SPEECH_DEFAULTS: {
      ...actual.XAI_SPEECH_DEFAULTS,
      voice: "sal",
      get language() {
        return profileLanguage() ?? actual.XAI_SPEECH_DEFAULTS.language;
      },
    },
  };
});

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  postJsonRequest: vi.fn(async () => ({
    response: new Response("audio-bytes", { headers: { "content-type": "audio/mpeg" } }),
    release: vi.fn(),
  })),
}));

afterEach(() => {
  vi.mocked(postJsonRequest).mockClear();
  profileLanguage.mockReset();
});

it("uses a different generated voice in lazy metadata and direct synthesis", async () => {
  const provider = createLazyXaiSpeechProvider({
    isProviderAuthProfileConfigured: () => false,
    isProviderAuthProfileConfiguredAsync: async () => false,
    resolveApiKeyForProvider: () => Promise.reject(new Error("unexpected xAI auth resolution")),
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

it("uses a different profile language only for missing speech inputs", async () => {
  const provider = createLazyXaiSpeechProvider({
    isProviderAuthProfileConfigured: () => false,
    isProviderAuthProfileConfiguredAsync: async () => false,
    resolveApiKeyForProvider: () => Promise.reject(new Error("unexpected xAI auth resolution")),
  });
  const request = {
    cfg: {},
    timeoutMs: 5_000,
    text: "hello",
    providerConfig: { apiKey: "xai-key", baseUrl: "https://api.x.ai/v1" },
  };
  profileLanguage.mockReturnValue("fr");
  await provider.synthesizeTelephony?.(request);
  expect(vi.mocked(postJsonRequest).mock.lastCall?.[0].body).toMatchObject({ language: "fr" });
  await provider.synthesizeTelephony?.({ ...request, providerOverrides: { language: "es" } });
  expect(vi.mocked(postJsonRequest).mock.lastCall?.[0].body).toMatchObject({ language: "es" });
});
