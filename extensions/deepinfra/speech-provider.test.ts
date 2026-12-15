import { afterAll, afterEach, assert, describe, expect, it, vi } from "vitest";
import { baseUrl, expectMediaRequest, expectRequestConfig } from "./media-request.test-support.js";
import { buildDeepInfraSpeechProvider } from "./speech-provider.js";

const model = "hexgrad/Kokoro-82M";
const voice = "af_bella";
const context = { cfg: {} as never, timeoutMs: 30_000 };
const http = vi.hoisted(() => ({
  assertOkOrThrowHttpError: vi.fn(async () => {}),
  postJsonRequest: vi.fn(),
  resolveProviderHttpRequestConfig:
    vi.fn<typeof import("openclaw/plugin-sdk/provider-http").resolveProviderHttpRequestConfig>(),
}));

vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>();
  http.resolveProviderHttpRequestConfig.mockImplementation(actual.resolveProviderHttpRequestConfig);
  return { ...actual, ...http };
});

afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/provider-http");
  vi.resetModules();
});

function mockAudioResponse() {
  const release = vi.fn(async () => {});
  http.postJsonRequest.mockResolvedValue({
    response: new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    release,
  });
  return release;
}

describe("deepinfra speech provider", () => {
  afterEach(() => {
    for (const mock of Object.values(http)) {
      mock.mockClear();
    }
    http.postJsonRequest.mockReset();
    vi.unstubAllEnvs();
  });

  it("normalizes provider-owned speech config", () => {
    const provider = buildDeepInfraSpeechProvider();
    expect(provider.defaultTimeoutMs).toBe(120_000);
    const resolved = provider.resolveConfig?.({
      ...context,
      rawConfig: {
        providers: {
          deepinfra: {
            apiKey: "sk-test",
            baseUrl: `${baseUrl}/`,
            modelId: `deepinfra/${model}`,
            voiceId: voice,
            speed: 1.1,
            responseFormat: " MP3 ",
          },
        },
      },
    });
    expect(resolved).toEqual({
      apiKey: "sk-test",
      baseUrl,
      model,
      voice,
      speed: 1.1,
      responseFormat: "mp3",
      extraBody: undefined,
    });
  });

  it("synthesizes OpenAI-compatible speech through DeepInfra", async () => {
    const release = mockAudioResponse();

    const result = await buildDeepInfraSpeechProvider().synthesize({
      text: "hello",
      cfg: {
        models: { providers: { deepinfra: { apiKey: "sk-deepinfra", baseUrl: `${baseUrl}/` } } },
      } as never,
      providerConfig: { model, voice, speed: 1.2 },
      target: "voice-note",
      timeoutMs: 12_345,
    });

    expectRequestConfig(http.resolveProviderHttpRequestConfig, "audio");
    expectMediaRequest(http.postJsonRequest, {
      path: "/audio/speech",
      apiKey: "sk-deepinfra",
      timeoutMs: 12_345,
      body: {
        model,
        input: "hello",
        voice,
        response_format: "mp3",
        speed: 1.2,
      },
    });
    expect(result.audioBuffer).toEqual(Buffer.from([1, 2, 3]));
    expect(result).toMatchObject({
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: true,
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it("uses DEEPINFRA_API_KEY when provider config omits apiKey", () => {
    vi.stubEnv("DEEPINFRA_API_KEY", "sk-env");
    expect(buildDeepInfraSpeechProvider().isConfigured({ ...context, providerConfig: {} })).toBe(
      true,
    );
  });

  it("lists the default voice and applies it when TTS and Talk omit a voice", async () => {
    const provider = buildDeepInfraSpeechProvider();
    expect(provider.voices).toEqual([voice]);
    expect(await provider.listVoices?.({})).toEqual([{ id: voice, name: voice }]);
    expect(provider.resolveConfig?.({ ...context, rawConfig: {} })).toMatchObject({ model, voice });
    expect(
      provider.resolveTalkConfig?.({
        ...context,
        baseTtsConfig: {},
        talkProviderConfig: { voiceId: "  " },
      }),
    ).toMatchObject({ model, voice });
    expect(http.postJsonRequest).not.toHaveBeenCalled();
  });

  it.each([
    [{}, undefined, voice, "mp3", true],
    [{ voice: " ", voiceId: " ", responseFormat: " OPUS " }, { voice: " " }, voice, "opus", true],
    [{ voiceId: " custom ", responseFormat: "flac" }, { voice: " " }, "custom", "flac", false],
    [{ voice: "custom", responseFormat: "wav" }, { voiceId: " request " }, "request", "wav", false],
    [
      { speakerVoice: "custom", responseFormat: "pcm" },
      { voice: "direct" },
      "direct",
      "pcm",
      false,
    ],
  ] as const)(
    "delivers the expected voice and format for config %j and override %j",
    async (config, providerOverrides, expectedVoice, outputFormat, voiceCompatible) => {
      const release = mockAudioResponse();
      const result = await buildDeepInfraSpeechProvider().synthesize({
        ...context,
        text: "hello",
        providerConfig: { apiKey: "test-key", ...config },
        providerOverrides,
        target: "audio-file",
      });
      expectMediaRequest(http.postJsonRequest, {
        path: "/audio/speech",
        apiKey: "test-key",
        timeoutMs: context.timeoutMs,
        body: { model, input: "hello", voice: expectedVoice, response_format: outputFormat },
      });
      expect(result).toMatchObject({
        outputFormat,
        fileExtension: `.${outputFormat}`,
        voiceCompatible,
      });
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("uses the generated voice for listing and synthesis on a different model", async () => {
    vi.resetModules();
    vi.doMock("./model-profiles/speech.generated.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./model-profiles/speech.generated.js")>()),
      DEEPINFRA_SPEECH_DEFAULTS: { voice: "fixture-voice" },
    }));
    try {
      const { default: catalog } = await import("./capability-catalog.js");
      const [provider] = catalog.speechProviders;
      assert(provider);
      expect(await provider.listVoices?.({})).toEqual([
        { id: "fixture-voice", name: "fixture-voice" },
      ]);
      const release = mockAudioResponse();
      await provider.synthesize({
        ...context,
        text: "hello",
        providerConfig: {
          apiKey: "test-key",
          modelId: "deepinfra/Qwen/Qwen3-TTS",
          extraBody: { language: "English" },
        },
        target: "audio-file",
      });
      expectMediaRequest(http.postJsonRequest, {
        path: "/audio/speech",
        apiKey: "test-key",
        timeoutMs: context.timeoutMs,
        body: {
          model: "Qwen/Qwen3-TTS",
          input: "hello",
          voice: "fixture-voice",
          response_format: "mp3",
          extra_body: { language: "English" },
        },
      });
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("./model-profiles/speech.generated.js");
      vi.resetModules();
    }
  });
});
