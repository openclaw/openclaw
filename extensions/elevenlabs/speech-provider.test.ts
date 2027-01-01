import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { afterAll, afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";
import { isValidElevenLabsVoiceId } from "./shared.js";
import { buildElevenLabsSpeechProvider } from "./speech-provider-factory.js";

const fetchMock = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/ssrf-runtime").fetchWithSsrFGuard>(),
);

vi.mock("./config-api.js", () => ({
  resolveElevenLabsApiKeyWithProfileFallback: () => null,
}));

// mock-isolation: Synthesis uses fixture-owned transport and never performs external requests.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchMock,
}));

const DIRECTIVE_POLICY = createSpeechDirectivePolicy();
const DEFAULT_VOICE_ID = "pMsXgVXv3BLzUgSXRplE";

const request = {
  text: "hello",
  cfg: {},
  providerConfig: { apiKey: "xi-test" },
  target: "voice-note" as const,
  timeoutMs: 1_000,
};

describe("elevenlabs speech provider", () => {
  const provider = buildElevenLabsSpeechProvider({ formatErrorMessage });
  function mockResponse(response: Response) {
    fetchMock.mockResolvedValue({
      response,
      finalUrl: "https://api.elevenlabs.io",
      release: async () => {},
    });
  }

  function sentRequest() {
    const [{ url, init }] = expectDefined(fetchMock.mock.calls[0], "ElevenLabs request");
    const raw = init?.body;
    assert(typeof raw === "string", "Expected a JSON request body");
    const body: unknown = JSON.parse(raw);
    return { url: new URL(url), body };
  }

  beforeEach(() => {
    fetchMock.mockReset();
    mockResponse(new Response(new Uint8Array([1, 2, 3])));
  });

  afterAll(() => {
    vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
    vi.resetModules();
  });

  afterEach(() => vi.unstubAllEnvs());

  it("checks a missing chosen ElevenLabs key once during readiness", async () => {
    const { withOpenClawTestState } = await import("openclaw/plugin-sdk/test-state");
    const { isTtsProviderConfiguredAsync, resolveTtsConfig } =
      await import("openclaw/plugin-sdk/tts-runtime");
    await withOpenClawTestState(
      {
        env: {
          ELEVENLABS_API_KEY: undefined,
          XI_API_KEY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        },
      },
      async (state) => {
        const cfg = {
          agents: { entries: { main: {} } },
          plugins: { allow: ["elevenlabs"] },
          tts: { provider: "elevenlabs" },
        };
        await state.writeConfig(cfg);
        await state.writeAuthProfiles({ version: 1, profiles: {} });
        const auth = await import("openclaw/plugin-sdk/provider-auth");
        const probe = vi.spyOn(auth, "isProviderAuthProfileConfiguredAsync");
        try {
          await expect(
            isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), provider, cfg, undefined, {
              prefs: {},
              agentDir: state.agentDir("main"),
            }),
          ).resolves.toBe(false);
          expect(probe).toHaveBeenCalledOnce();
        } finally {
          probe.mockRestore();
        }
      },
    );
  });

  it.each([
    ["stability", "0", true, { overrides: { voiceSettings: { style: 0.25, stability: 0 } } }],
    ["similarity", "Infinity", true, { warnings: ["invalid similarityBoost value"] }],
    ["speed", "1.5", true, { overrides: { voiceSettings: { style: 0.25, speed: 1.2 } } }],
    ["speed", "invalid", false, {}],
  ] as const)(
    "preserves the %s=%s voice-setting directive",
    (key, value, allowVoiceSettings, expected) => {
      expect(
        provider.parseDirectiveToken?.({
          key,
          value,
          policy: { ...DIRECTIVE_POLICY, allowVoiceSettings },
          currentOverrides: { voiceId: "existing-voice", voiceSettings: { style: 0.25 } },
        }),
      ).toEqual({ handled: true, ...expected });
    },
  );

  it("keeps voice aliases and the output format in the resolved Talk config", () => {
    const voiceAliases = { narrator: "CwhRBWXzGAHq8TQ4Fs17" };
    const config = provider.resolveTalkConfig?.({
      cfg: {},
      baseTtsConfig: {},
      talkProviderConfig: { voiceAliases, outputFormat: "mp3_44100_128" },
      timeoutMs: 1_000,
    });
    expect(config).toMatchObject({ voiceAliases, outputFormat: "mp3_44100_128" });
    expect(config?.voiceId).toBeUndefined();
  });

  it.each([
    ["default", undefined, undefined, undefined, DEFAULT_VOICE_ID],
    ["blank", " ", " ", " ", DEFAULT_VOICE_ID],
    ["TTS", "ttsVoice123", undefined, " ", "ttsVoice123"],
    ["Talk", "ttsVoice123", "talkVoice123", undefined, "talkVoice123"],
    ["per-call", "ttsVoice123", "talkVoice123", " callVoice123 ", "callVoice123"],
  ] as const)(
    "sends the %s voice on the ElevenLabs Talk request",
    async (_source, ttsVoice, talkVoice, callVoice, expected) => {
      const talkProviderConfig = { voiceId: talkVoice };
      const providerConfig = expectDefined(
        provider.resolveTalkConfig?.({
          cfg: {},
          baseTtsConfig: {
            providers: { elevenlabs: { ...request.providerConfig, voiceId: ttsVoice } },
          },
          talkProviderConfig,
          timeoutMs: request.timeoutMs,
        }),
        "resolved Talk config",
      );
      const providerOverrides = provider.resolveTalkOverrides?.({
        talkProviderConfig,
        params: { voiceId: callVoice },
      });
      await provider.synthesize({
        ...request,
        target: "audio-file",
        providerConfig,
        providerOverrides,
      });
      const { url } = sentRequest();
      expect(url.pathname).toBe(`/v1/text-to-speech/${expected}`);
      expect(url.searchParams.get("output_format")).toBe("mp3_44100_128");
    },
  );

  it("uses the default voice for Opus voice notes", async () => {
    const result = await provider.synthesize(request);
    const { url } = sentRequest();
    expect(url.pathname).toBe(`/v1/text-to-speech/${DEFAULT_VOICE_ID}`);
    expect(url.searchParams.get("output_format")).toBe("opus_48000_64");
    expect(result).toMatchObject({ fileExtension: ".opus", voiceCompatible: true });
  });

  it("uses the generated speed and playback format within each delivery mode", async () => {
    vi.resetModules();
    vi.doMock("./model-profiles/speech.generated.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
      return {
        ...actual,
        ELEVENLABS_SPEECH_DEFAULTS: {
          ...actual.ELEVENLABS_SPEECH_DEFAULTS,
          speed: 1.1,
          outputFormat: "opus",
        },
      };
    });
    try {
      const factory = await import("./speech-provider-factory.js");
      const profiled = factory.buildElevenLabsSpeechProvider({ formatErrorMessage });
      const providerConfig = { ...request.providerConfig, voiceSettings: { speed: 0.9 } };
      const providerOverrides = { voiceSettings: { speed: 0.8 }, outputFormat: "mp3_44100_128" };
      for (const [method, target, settings, expected, format] of [
        ["synthesize", "audio-file", {}, 1.1, "opus_48000_64"],
        ["synthesize", "voice-note", {}, 1.1, "opus_48000_64"],
        ["streamSynthesize", "audio-file", {}, 1.1, "opus_48000_64"],
        ["synthesizeTelephony", "telephony", {}, 1.1, "pcm_22050"],
        ["synthesize", "audio-file", { providerConfig }, 0.9, "opus_48000_64"],
        [
          "streamSynthesize",
          "audio-file",
          { providerConfig, providerOverrides },
          0.8,
          "mp3_44100_128",
        ],
      ] as const) {
        fetchMock.mockClear();
        mockResponse(new Response(new Uint8Array([1, 2, 3])));
        const synthesize = expectDefined(profiled[method], method);
        const result = await synthesize({ ...request, target, ...settings });
        if ("release" in result) {
          await result.release?.();
        }
        const { body, url } = sentRequest();
        expect(url.searchParams.get("output_format")).toBe(format);
        expect(result.outputFormat).toBe(format);
        expect(body, `${method} ${target}`).toHaveProperty("voice_settings.speed", expected);
      }
    } finally {
      vi.doUnmock("./model-profiles/speech.generated.js");
      vi.resetModules();
    }
  });

  it("keeps general speech playable when a raw output format is saved", async () => {
    const config = provider.resolveConfig?.({
      cfg: {},
      rawConfig: {
        providers: { elevenlabs: { ...request.providerConfig, outputFormat: "pcm_44100" } },
      },
      timeoutMs: request.timeoutMs,
    });
    const result = await provider.synthesize({
      ...request,
      target: "audio-file",
      providerConfig: expectDefined(config, "resolved ElevenLabs config"),
    });
    expect(config?.voiceId).toBeUndefined();
    const { url } = sentRequest();
    expect(url.pathname).toBe(`/v1/text-to-speech/${DEFAULT_VOICE_ID}`);
    expect(url.searchParams.get("output_format")).toBe("mp3_44100_128");
    expect(result.outputFormat).toBe("mp3_44100_128");
  });

  it("forwards the core-resolved voice-list timeout", async () => {
    mockResponse(Response.json({ voices: [] }));
    await provider.listVoices?.({ providerConfig: request.providerConfig, timeoutMs: 30_000 });
    expect(fetchMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30_000 }));
  });

  it("rejects blank credentials across discovery and synthesis before requests", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "   ");
    vi.stubEnv("XI_API_KEY", "   ");
    const providerConfig = { apiKey: "   " };
    const blankRequest = { ...request, providerConfig };

    expect(await provider.isConfiguredAsync?.(blankRequest)).toBe(false);
    await expect(
      provider.listVoices?.({ apiKey: "   ", providerConfig, timeoutMs: 1_000 }),
    ).rejects.toThrow("ElevenLabs API key missing");
    for (const synthesize of [
      provider.synthesize,
      provider.streamSynthesize,
      provider.synthesizeTelephony,
    ]) {
      await expect(synthesize?.(blankRequest)).rejects.toThrow("ElevenLabs API key missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["eleven_turbo_v2_5", "eleven_flash_v2_5"],
    ["eleven_monolingual_v1", "eleven_multilingual_v2"],
  ])(
    "normalizes %s and voice-setting overrides before telephony synthesis",
    async (modelId, expectedModel) => {
      await provider.synthesizeTelephony?.({
        ...request,
        providerConfig: {
          apiKey: "xi-test",
          modelId: "eleven_multilingual_v2",
          voiceSettings: { stability: -1, similarityBoost: 2, style: Number.NaN, speed: 1.5 },
        },
        providerOverrides: { modelId, voiceSettings: { speed: 0.5 } },
      });
      const { body, url } = sentRequest();
      expect(url.pathname).toBe(`/v1/text-to-speech/${DEFAULT_VOICE_ID}`);
      expect(url.searchParams.get("output_format")).toBe("pcm_22050");
      expect(body).toHaveProperty("model_id", expectedModel);
      expect(body).toHaveProperty("voice_settings", {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0,
        use_speaker_boost: true,
        speed: 0.7,
      });
    },
  );

  it("validates ElevenLabs voice ID length and character rules", () => {
    for (const [value, expected] of [
      ["a1b2c3d4e5", true],
      ["a".repeat(40), true],
      ["123456789", false],
      ["a".repeat(41), false],
      ["pMsXgVXv3BLz-gSXRplE", false],
      ["../../../etc/passwd", false],
      ["voice?param=value", false],
    ] as const) {
      expect(isValidElevenLabsVoiceId(value), value).toBe(expected);
    }
  });

  it("returns future-format metadata and drops invalid latency for a voice-note override", async () => {
    const expected = { outputFormat: "future_123", fileExtension: ".bin", voiceCompatible: false };
    const result = await provider.synthesize({
      ...request,
      providerOverrides: { outputFormat: expected.outputFormat, latencyTier: 2.5 },
    });
    expect(sentRequest().url.searchParams.get("output_format")).toBe(expected.outputFormat);
    expect(sentRequest().url.searchParams.has("optimize_streaming_latency")).toBe(false);
    expect(result).toEqual({ audioBuffer: Buffer.from([1, 2, 3]), ...expected });
  });

  it("returns truthful stream metadata for an output override and releases the stream once", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    mockResponse(new Response(stream, { headers: { "content-type": "audio/mpeg" } }));
    const result = await expectDefined(
      provider.streamSynthesize,
      "streamSynthesize",
    )({
      ...request,
      providerOverrides: { outputFormat: "pcm_44100" },
    });
    expect(sentRequest().url.searchParams.get("output_format")).toBe("pcm_44100");
    expect(result).toMatchObject({
      outputFormat: "pcm_44100",
      fileExtension: ".pcm",
      voiceCompatible: false,
    });
    const release = expectDefined(result.release, "stream release");
    expect(cancel).not.toHaveBeenCalled();
    await release();
    await release();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
