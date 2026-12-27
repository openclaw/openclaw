import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { requireFirstPostJsonRecordRequest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpenRouterSpeechProvider } from "./speech-provider.js";

const { assertOkOrThrowHttpErrorMock, postJsonRequestMock } = vi.hoisted(() => ({
  assertOkOrThrowHttpErrorMock: vi.fn(async () => {}),
  postJsonRequestMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  assertOkOrThrowHttpError: assertOkOrThrowHttpErrorMock,
  postJsonRequest: postJsonRequestMock,
}));

function requireHeaders(value: unknown): Headers {
  if (!(value instanceof Headers)) {
    throw new Error("expected OpenRouter speech request headers");
  }
  return value;
}

function synthesize(
  modelProvider: { apiKey?: string; baseUrl: string },
  providerConfig: { baseUrl?: string } = {},
) {
  return buildOpenRouterSpeechProvider().synthesize({
    text: "private proxy speech",
    cfg: { models: { providers: { openrouter: modelProvider } } } as never,
    providerConfig,
    target: "voice-note",
    timeoutMs: 5000,
  });
}

function mockAudioResponse() {
  postJsonRequestMock.mockResolvedValue({
    response: new Response(new Uint8Array([1]), { status: 200 }),
    release: vi.fn(async () => {}),
  });
}

async function withSpeechDefaults(
  overrides: { voice?: string; outputFormat?: string },
  check: (provider: ReturnType<typeof buildOpenRouterSpeechProvider>) => Promise<void>,
) {
  vi.resetModules();
  vi.doMock("./model-profiles/speech.generated.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
    return {
      ...actual,
      OPENROUTER_SPEECH_DEFAULTS: { ...actual.OPENROUTER_SPEECH_DEFAULTS, ...overrides },
    };
  });
  try {
    const { default: catalog } = await import("./capability-catalog.js");
    await check(expectDefined(catalog.speechProviders[0], "OpenRouter speech provider"));
  } finally {
    vi.doUnmock("./model-profiles/speech.generated.js");
    vi.resetModules();
  }
}

function expectDestination(url: string) {
  const request = requireFirstPostJsonRecordRequest(
    postJsonRequestMock,
    "OpenRouter speech request",
  );
  expect(request.url).toBe(url);
  expect(requireHeaders(request.headers).get("authorization")).toBe(
    "Bearer synthetic-private-proxy-key",
  );
}

describe("openrouter speech provider", () => {
  afterEach(() => {
    assertOkOrThrowHttpErrorMock.mockClear();
    postJsonRequestMock.mockReset();
    vi.unstubAllEnvs();
  });

  it.each([
    ["elevenlabs/eleven-multilingual-v2", 1.5, 1.2],
    ["elevenlabs/eleven-multilingual-v2", 0.5, 0.7],
    ["hexgrad/kokoro-82m", 1.5, 1.5],
  ] as const)("sends %s speed %s as %s", async (model, speed, expected) => {
    mockAudioResponse();
    await buildOpenRouterSpeechProvider().synthesize({
      text: "hello",
      cfg: {},
      providerConfig: { apiKey: "sk-test", speed },
      providerOverrides: { model },
      target: "audio-file",
      timeoutMs: 1_000,
    });
    const { body } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "speech request");
    expect(body).toHaveProperty("speed", expected);
  });

  it("uses the generated voice for catalog discovery and synthesis", async () => {
    await withSpeechDefaults({ voice: "af_bella" }, async (provider) => {
      expect(provider.voices).toEqual(["af_bella"]);
      expect(await provider.listVoices?.({})).toEqual([{ id: "af_bella", name: "af_bella" }]);
      const providerConfig = expectDefined(
        provider.resolveConfig?.({
          cfg: {},
          rawConfig: { providers: { openrouter: { apiKey: "sk-test" } } },
          timeoutMs: 1_000,
        }),
        "OpenRouter speech config",
      );
      expect(providerConfig.voice).toBe("af_bella");
      mockAudioResponse();
      const result = await provider.synthesize({
        text: "hello",
        cfg: {},
        providerConfig,
        target: "voice-note",
        timeoutMs: 1_000,
      });
      const { body } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "speech request");
      expect(body).toEqual({
        model: "hexgrad/kokoro-82m",
        input: "hello",
        voice: "af_bella",
        response_format: "mp3",
      });
      expect(result).toMatchObject({ fileExtension: ".mp3", voiceCompatible: true });
    });
  });

  it("uses the generated format only when speech and Talk leave it unset", async () => {
    await withSpeechDefaults({ outputFormat: "pcm" }, async (provider) => {
      const ctx = { cfg: {}, timeoutMs: 1_000 };
      const direct = { apiKey: "sk-test", responseFormat: " MP3 " };
      const baseTtsConfig = { providers: { openrouter: direct } };
      const resolveTalk = (responseFormat: string) =>
        expectDefined(
          provider.resolveTalkConfig?.({
            ...ctx,
            baseTtsConfig,
            talkProviderConfig: { responseFormat },
          }),
          "OpenRouter Talk config",
        );
      const config = expectDefined(
        provider.resolveConfig?.({
          ...ctx,
          rawConfig: { providers: { openrouter: { apiKey: "sk-test" } } },
        }),
        "OpenRouter speech config",
      );
      expect(config.responseFormat).toBeUndefined();
      const inherited = resolveTalk(" ");
      expect(inherited.responseFormat).toBe("mp3");
      const explicit = resolveTalk(" PCM ");
      expect(explicit.responseFormat).toBe("pcm");
      for (const [target, providerConfig, expected] of [
        ["audio-file", config, "pcm"],
        ["voice-note", config, "pcm"],
        ["audio-file", { ...direct, responseFormat: " " }, "pcm"],
        ["audio-file", direct, "mp3"],
        ["voice-note", direct, "mp3"],
        ["voice-note", inherited, "mp3"],
        ["audio-file", explicit, "pcm"],
      ] as const) {
        postJsonRequestMock.mockClear();
        mockAudioResponse();
        const result = await provider.synthesize({ ...ctx, text: "hello", target, providerConfig });
        expect(postJsonRequestMock).toHaveBeenCalledOnce();
        const { body } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "speech request");
        expect(body).toMatchObject({ voice: "af_alloy", response_format: expected });
        expect(result).toMatchObject({
          outputFormat: expected,
          fileExtension: `.${expected}`,
          voiceCompatible: expected === "mp3",
        });
      }
    });
  });

  it("rejects unsupported formats before sending a speech request", async () => {
    const provider = buildOpenRouterSpeechProvider();
    const ctx = { cfg: {}, timeoutMs: 1_000 };
    const providerConfig = { apiKey: "sk-test", responseFormat: " WAV " };
    const rawConfig = { providers: { openrouter: providerConfig } };
    const error = "Invalid OpenRouter speech responseFormat: wav";
    expect(() => provider.resolveConfig?.({ ...ctx, rawConfig })).toThrow(error);
    expect(() =>
      provider.resolveTalkConfig?.({
        ...ctx,
        baseTtsConfig: {},
        talkProviderConfig: providerConfig,
      }),
    ).toThrow(error);
    await expect(
      provider.synthesize({ ...ctx, text: "hello", target: "voice-note", providerConfig }),
    ).rejects.toThrow(error);
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    [" ", "af_heart"],
    [" af_sky ", "af_sky"],
  ])("resolves voice override %j before PCM delivery", async (voiceId, expected) => {
    mockAudioResponse();
    const result = await buildOpenRouterSpeechProvider().synthesize({
      text: "hello",
      cfg: {},
      providerConfig: { apiKey: "sk-test", speakerVoice: "af_heart", responseFormat: "pcm" },
      providerOverrides: { voiceId },
      target: "audio-file",
      timeoutMs: 1_000,
    });
    const { body } = requireFirstPostJsonRecordRequest(postJsonRequestMock, "speech request");
    expect(body).toMatchObject({ voice: expected, response_format: "pcm" });
    expect(result).toMatchObject({ fileExtension: ".pcm", voiceCompatible: false });
  });

  it("advertises the documented ElevenLabs route", () => {
    expect(buildOpenRouterSpeechProvider().models).toContain("elevenlabs/eleven-turbo-v2");
  });

  it("normalizes provider-owned speech config", () => {
    const provider = buildOpenRouterSpeechProvider();
    const extra = { options: { openai: { instructions: "Speak warmly." } } };
    const resolved = provider.resolveConfig?.({
      cfg: {} as never,
      timeoutMs: 30_000,
      rawConfig: {
        providers: {
          openrouter: {
            apiKey: "sk-test",
            baseUrl: "https://openrouter.ai/v1/",
            modelId: "google/gemini-3.1-flash-tts-preview",
            voiceId: "Kore",
            speed: 1.1,
            responseFormat: " MP3 ",
            provider: extra,
          },
        },
      },
    });

    expect(resolved).toEqual({
      apiKey: "sk-test",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "google/gemini-3.1-flash-tts-preview",
      voice: "Kore",
      speed: 1.1,
      responseFormat: "mp3",
      provider: extra,
    });
  });

  it("never sends a custom model-provider credential to the public speech endpoint", async () => {
    mockAudioResponse();
    const result = await synthesize({
      apiKey: "synthetic-private-proxy-key",
      baseUrl: "https://private.example.invalid/router/v1///",
    });

    expectDestination("https://private.example.invalid/router/v1/audio/speech");
    expect(
      requireFirstPostJsonRecordRequest(postJsonRequestMock, "speech request").body,
    ).toMatchObject({
      model: "hexgrad/kokoro-82m",
      input: "private proxy speech",
      voice: "af_alloy",
      response_format: "mp3",
    });
    expect(result.audioBuffer).toEqual(Buffer.from([1]));
  });

  it("preserves a speech-specific custom destination over the model-provider base URL", async () => {
    mockAudioResponse();
    await synthesize(
      {
        apiKey: "synthetic-private-proxy-key",
        baseUrl: "https://model-proxy.example.invalid/v1",
      },
      { baseUrl: "https://speech-proxy.example.invalid/router/v1///" },
    );

    expectDestination("https://speech-proxy.example.invalid/router/v1/audio/speech");
  });

  it("does not synthesize when a configured private destination has no credential", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");

    await expect(synthesize({ baseUrl: "https://private.example.invalid/v1" })).rejects.toThrow(
      "OpenRouter API key missing",
    );
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  });

  it("defaults to a live-proven OpenRouter TTS model", () => {
    const provider = buildOpenRouterSpeechProvider();
    expect(provider.defaultTimeoutMs).toBe(120_000);
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "plugin.openrouter.speech-synthesis": 150_000 }),
    );
    expect(provider.defaultTimeoutMs).toBe(150_000);
    expect(provider.voices).toEqual(["af_alloy"]);

    expect(
      provider.resolveConfig?.({ cfg: {} as never, rawConfig: {}, timeoutMs: 30_000 }),
    ).toEqual({
      model: "hexgrad/kokoro-82m",
      voice: "af_alloy",
      responseFormat: undefined,
      provider: undefined,
    });
  });

  it("uses OPENROUTER_API_KEY when provider config omits apiKey", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-env");
    const provider = buildOpenRouterSpeechProvider();

    expect(provider.isConfigured({ cfg: {} as never, providerConfig: {}, timeoutMs: 30_000 })).toBe(
      true,
    );
  });
});
