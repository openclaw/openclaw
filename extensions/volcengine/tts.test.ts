import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { parseTtsDirectives } from "openclaw/plugin-sdk/speech";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";
import { createClosedChunkStream } from "../test-support/streaming-error-response.js";
import { buildVolcengineSpeechProvider } from "./speech-provider.js";

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

function mockResponse(
  response = Response.json({ code: 0, data: Buffer.from("voice-audio").toString("base64") }),
) {
  const release = vi.fn();
  fetchWithSsrFGuardMock.mockResolvedValue({ response, release });
  return release;
}

function lastRequestBody() {
  return JSON.parse(fetchWithSsrFGuardMock.mock.calls.at(-1)![0].init.body) as {
    req_params?: { audio_params?: Record<string, unknown>; [key: string]: unknown };
    audio?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

const directivePolicy = createSpeechDirectivePolicy();
const provider = buildVolcengineSpeechProvider();
const isConfigured = (providerConfig: Record<string, unknown> = {}) =>
  provider.isConfiguredAsync?.({ providerConfig, timeoutMs: 30000 });

const TTS_ENV_KEYS = [
  "BYTEPLUS_SEED_SPEECH_API_KEY",
  "VOLCENGINE_TTS_API_KEY",
  "VOLCENGINE_TTS_APPID",
  "VOLCENGINE_TTS_TOKEN",
] as const;

beforeEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  vi.stubEnv("VOLCENGINE_TTS_VOICE", undefined);
  for (const key of TTS_ENV_KEYS) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => vi.unstubAllEnvs());

function requestBody(): unknown {
  const body: unknown = fetchWithSsrFGuardMock.mock.calls[0]?.[0].init.body;
  assert(typeof body === "string", "Expected a JSON speech request");
  return JSON.parse(body);
}

function synthesize(
  providerConfig: Record<string, unknown> = { apiKey: "test-api-key" },
  overrides: Partial<Parameters<typeof provider.synthesize>[0]> = {},
  speech = provider,
) {
  return speech.synthesize({
    text: "hello",
    cfg: {},
    providerConfig,
    target: "audio-file",
    timeoutMs: 1000,
    ...overrides,
  });
}

describe("Volcengine speech provider", () => {
  it("reports configured for legacy appId and token in providerConfig", async () => {
    expect(await isConfigured({ appId: "test-app-id", token: "test-token" })).toBe(true);
  });

  it("falls back to env vars for credentials", async () => {
    vi.stubEnv("BYTEPLUS_SEED_SPEECH_API_KEY", "env-api-key");
    expect(await isConfigured()).toBe(true);
  });

  it("rejects blank Seed and legacy credentials before requests", async () => {
    for (const key of TTS_ENV_KEYS) {
      vi.stubEnv(key, "   ");
    }
    const providerConfig = { apiKey: "   ", appId: "   ", token: "   " };

    expect(await isConfigured(providerConfig)).toBe(false);
    await expect(synthesize(providerConfig)).rejects.toThrow("Volcengine TTS credentials missing");

    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });

  it("lists voices with locale and gender", async () => {
    const voices = await provider.listVoices?.({});
    expect(voices?.[0]).toEqual({
      id: "en_female_anna_mars_bigtts",
      name: "anna",
      locale: "en-US",
      gender: "female",
    });
  });

  async function withSpeechDefaults(
    overrides: { voice?: string; speed?: number; outputFormat?: "mp3" | "opus" },
    check: (speech: typeof provider) => Promise<void>,
  ) {
    vi.resetModules();
    vi.doMock("./model-profiles/speech.generated.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
      return {
        ...actual,
        VOLCENGINE_SPEECH_DEFAULTS: { ...actual.VOLCENGINE_SPEECH_DEFAULTS, ...overrides },
      };
    });
    try {
      const { default: catalog } = await import("./capability-catalog.js");
      await check(expectDefined(catalog.speechProviders[0], "Volcengine speech provider"));
    } finally {
      vi.doUnmock("./model-profiles/speech.generated.js");
      vi.resetModules();
    }
  }

  it("uses the generated voice without rewriting the advertised catalog", async () => {
    await withSpeechDefaults({ voice: "en_male_adam_mars_bigtts" }, async (speech) => {
      expect(speech.id).toBe("volcengine");
      expect(speech.aliases).toEqual(["bytedance", "doubao"]);
      expect(await speech.listVoices?.({})).toEqual(await provider.listVoices?.({}));
      mockResponse();
      await speech.synthesize({
        text: "hello",
        cfg: {},
        providerConfig: { apiKey: "test-api-key" },
        target: "audio-file",
        timeoutMs: 1000,
      });
      expect(requestBody()).toHaveProperty("req_params.speaker", "en_male_adam_mars_bigtts");
    });
  });

  it.each([
    ["volcengine", "speakerVoice", true],
    ["bytedance", "volcengine_voice", true],
    ["doubao", "volcenginevoice", true],
    ["doubao", "voice", false],
  ] as const)("routes %s/%s with allowVoice=%s", async (alias, key, allowVoice) => {
    const { overrides, warnings } = parseTtsDirectives(
      `[[tts:provider=${alias} ${key}=en_male_smith_mars_bigtts]]`,
      { ...directivePolicy, allowVoice },
      { providers: [provider] },
    );
    expect(warnings).toEqual([]);
    mockResponse();
    await synthesize(
      { apiKey: "test-api-key", voice: "en_female_sarah_mars_bigtts" },
      { providerOverrides: overrides.providerOverrides?.volcengine },
    );
    expect(requestBody()).toHaveProperty(
      "req_params.speaker",
      allowVoice ? "en_male_smith_mars_bigtts" : "en_female_sarah_mars_bigtts",
    );
  });

  it("sends the documented Seed Speech API key payload and returns voice-note Opus metadata", async () => {
    const release = mockResponse();

    const result = await synthesize(
      { apiKey: "test-api-key", emotion: "happy", speedRatio: 1.2 },
      {
        target: "voice-note",
        providerOverrides: { voice: "zh_male_aojiao_mars_bigtts", speedRatio: 0.9 },
        timeoutMs: 1234,
      },
    );

    expect(result).toEqual({
      audioBuffer: Buffer.from("voice-audio"),
      outputFormat: "opus",
      fileExtension: ".opus",
      voiceCompatible: true,
    });

    expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith({
      url: "https://voice.ap-southeast-1.bytepluses.com/api/v3/tts/unidirectional",
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Connection: "keep-alive",
          "X-Api-Key": "test-api-key",
          "X-Api-Resource-Id": "seed-tts-1.0",
          "X-Api-App-Key": "aGjiRDfUWi",
        },
        body: JSON.stringify({
          user: { uid: "openclaw" },
          req_params: {
            text: "hello",
            speaker: "zh_male_aojiao_mars_bigtts",
            audio_params: {
              format: "ogg_opus",
              sample_rate: 24000,
              speech_rate: -10,
              emotion: "happy",
            },
          },
        }),
      },
      timeoutMs: 1234,
      policy: { hostnameAllowlist: ["voice.ap-southeast-1.bytepluses.com"] },
      auditContext: "volcengine.tts",
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0.2, -50],
    [1.5, 50],
    [3, 100],
  ])("maps a configured speedRatio of %s to v3 speech_rate %i", async (speedRatio, speechRate) => {
    mockResponse();

    await synthesize({ apiKey: "test-api-key", speedRatio });

    const body = lastRequestBody();
    expect(body.req_params?.audio_params).toMatchObject({
      format: "mp3",
      sample_rate: 24000,
      speech_rate: speechRate,
    });
    expect(body.req_params).not.toHaveProperty("speed_ratio");
  });

  it("omits v3 speech_rate and emotion when neither is configured", async () => {
    mockResponse();

    await synthesize({ apiKey: "test-api-key" });

    const body = lastRequestBody();
    expect(body.req_params?.audio_params).toEqual({ format: "mp3", sample_rate: 24000 });
    expect(body.req_params).not.toHaveProperty("speed_ratio");
    expect(body.req_params).not.toHaveProperty("emotion");
  });

  it("keeps the legacy v1 audio.speed_ratio payload shape", async () => {
    mockResponse(
      Response.json({ code: 3000, data: Buffer.from("voice-audio").toString("base64") }),
    );

    await synthesize({ appId: "app-id", token: "test-token", speedRatio: 1.5, emotion: "happy" });

    const request = fetchWithSsrFGuardMock.mock.calls.at(-1)![0];
    expect(request.url).toBe("https://openspeech.bytedance.com/api/v1/tts");
    expect(JSON.parse(request.init.body)).toEqual({
      app: { appid: "app-id", token: "test-token", cluster: "volcano_tts" },
      user: { uid: "openclaw" },
      audio: {
        voice_type: "en_female_anna_mars_bigtts",
        encoding: "mp3",
        speed_ratio: 1.5,
        volume_ratio: 1,
        pitch_ratio: 1,
        emotion: "happy",
      },
      request: {
        reqid: expect.any(String),
        text: "hello",
        text_type: "plain",
        operation: "query",
      },
    });
  });

  it("drops malformed speed ratios before synthesis", async () => {
    mockResponse();

    await synthesize(
      { apiKey: "test-api-key", speedRatio: 4 },
      {
        providerOverrides: { speedRatio: -1 },
      },
    );

    const body = lastRequestBody();
    expect(body.req_params?.audio_params).toEqual({ format: "mp3", sample_rate: 24000 });
    expect(body.req_params).not.toHaveProperty("speed_ratio");
  });

  it("joins streamed Seed Speech audio frames", async () => {
    const release = mockResponse(
      new Response(
        [
          JSON.stringify({ code: 0, message: "" }),
          JSON.stringify({ code: 0, data: Buffer.from("audio-1").toString("base64") }),
          JSON.stringify({ code: 0, data: Buffer.from("audio-2").toString("base64") }),
          JSON.stringify({ code: 20000000, message: "ok", data: null }),
        ].join("\n"),
      ),
    );

    const { audioBuffer } = await synthesize();

    expect(audioBuffer.toString()).toBe("audio-1audio-2");
    expect(release).toHaveBeenCalledTimes(1);
  });

  describe.each([
    {
      name: "BytePlus Seed Speech",
      code: 0,
      params: { apiKey: "secret-api-key" },
      secret: "secret-api-key",
      failure: { header: { code: 45000000, message: "speaker permission denied" } },
      status: 403,
      error: "BytePlus Seed Speech TTS error 45000000: speaker permission denied",
    },
    {
      name: "Volcengine",
      code: 3000,
      params: { appId: "app-id", token: "secret-token" },
      secret: "secret-token",
      failure: { code: 3001, message: "load grant failed" },
      status: 401,
      error: "Volcengine TTS error 3001: load grant failed",
    },
  ])("$name responses", ({ name, code, params, secret, failure, status, error }) => {
    const mockAudio = () =>
      mockResponse(Response.json({ code, data: Buffer.from("voice-audio").toString("base64") }));

    it("selects the profile codec for playback and keeps voice notes on Opus", async () => {
      await withSpeechDefaults({ outputFormat: "opus" }, async (profiled) => {
        for (const [speech, target] of [
          [profiled, "audio-file"],
          [profiled, "voice-note"],
          [provider, "voice-note"],
        ] as const) {
          fetchWithSsrFGuardMock.mockClear();
          const release = mockAudio();
          const result = await synthesize(params, { target }, speech);
          expect(requestBody()).toMatchObject(
            code === 0
              ? { req_params: { audio_params: { format: "ogg_opus", sample_rate: 24_000 } } }
              : { audio: { encoding: "ogg_opus" } },
          );
          expect(result).toEqual({
            audioBuffer: Buffer.from("voice-audio"),
            outputFormat: "opus",
            fileExtension: ".opus",
            voiceCompatible: target === "voice-note",
          });
          expect(release).toHaveBeenCalledTimes(1);
        }
      });
    });

    it("resolves profile speed and overrides before encoding neutral speed", async () => {
      await withSpeechDefaults({ speed: 1.25 }, async (profiled) => {
        for (const [speech, config, providerOverrides, expected] of [
          [provider, { speedRatio: 4 }, { speedRatio: -1 }, 1],
          [profiled, {}, {}, 1.25],
          [profiled, { speedRatio: 4 }, { speedRatio: -1 }, 1.25],
          [profiled, { speedRatio: 1 }, {}, 1],
          [profiled, { speedRatio: 0.8 }, { speedRatio: -1 }, 0.8],
          [profiled, { speedRatio: 0.8 }, { speedRatio: 1 }, 1],
          [profiled, { speedRatio: 0.8 }, { speedRatio: 1.2 }, 1.2],
        ] as const) {
          fetchWithSsrFGuardMock.mockClear();
          mockAudio();
          await synthesize({ ...params, ...config }, { providerOverrides }, speech);
          const body = requestBody();
          if (code === 0 && expected === 1) {
            expect(body).toHaveProperty("req_params.speaker", "en_female_anna_mars_bigtts");
            expect(body).not.toHaveProperty("req_params.speed_ratio");
            expect(body).not.toHaveProperty("req_params.audio_params.speech_rate");
          } else if (code === 0) {
            expect(body).toHaveProperty(
              "req_params.audio_params.speech_rate",
              Math.round((expected - 1) * 100),
            );
            expect(body).not.toHaveProperty("req_params.speed_ratio");
          } else {
            expect(body).toHaveProperty("audio.speed_ratio", expected);
          }
        }
      });
    });

    it.each([
      [undefined, undefined, undefined, "en_female_anna_mars_bigtts"],
      [" ", " ", " ", "en_female_anna_mars_bigtts"],
      [" env-voice ", " ", undefined, "env-voice"],
      ["env-voice", " config-voice ", " ", "config-voice"],
      ["env-voice", "config-voice", " call-voice ", "call-voice"],
    ] as const)(
      "sends the selected voice for env=%j, config=%j and override=%j",
      async (env, voice, override, expected) => {
        vi.stubEnv("VOLCENGINE_TTS_VOICE", env);
        const config = expectDefined(
          provider.resolveConfig?.({
            cfg: {},
            rawConfig: { providers: { volcengine: { ...params, voice } } },
            timeoutMs: 1000,
          }),
          "Volcengine speech config",
        );
        mockAudio();
        const result = await synthesize(config, { providerOverrides: { voice: override } });
        if (code === 0) {
          expect(requestBody()).toEqual({
            user: { uid: "openclaw" },
            req_params: {
              text: "hello",
              speaker: expected,
              audio_params: { format: "mp3", sample_rate: 24000 },
            },
          });
        } else {
          expect(requestBody()).toHaveProperty("audio", {
            voice_type: expected,
            encoding: "mp3",
            speed_ratio: 1,
            volume_ratio: 1,
            pitch_ratio: 1,
          });
        }
        expect(result).toEqual({
          audioBuffer: Buffer.from("voice-audio"),
          outputFormat: "mp3",
          fileExtension: ".mp3",
          voiceCompatible: false,
        });
      },
    );

    it.each([
      [
        "malformed base64",
        () => Response.json({ code, data: "%%%not-base64!!" }),
        `${name} TTS returned malformed base64 audio data`,
      ],
      ["invalid UTF-8", () => new Response(new Uint8Array([0xff])), TypeError],
      ["provider error", () => Response.json(failure, { status }), error],
      [
        "oversized response",
        () =>
          new Response(
            createClosedChunkStream([new Uint8Array(16 * 1024 * 1024), new Uint8Array(1)]),
          ),
        `${name} TTS response exceeds 16777216 bytes`,
      ],
    ] as const)("rejects %s; redacts and releases", async (_label, response, expected) => {
      const release = mockResponse(response());
      await expect(synthesize(params)).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(typeof expected === "string" ? Error : expected);
        if (typeof expected === "string") {
          expect(err).toHaveProperty("message", expected);
        }
        expect(err).not.toHaveProperty("message", expect.stringContaining(secret));
        return true;
      });
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["speed", "0.2", { overrides: { speedRatio: 0.2 } }],
    ["speedratio", "1.25", { overrides: { speedRatio: 1.25 } }],
    ["speed_ratio", "3", { overrides: { speedRatio: 3 } }],
    ["speed", "0x1", { warnings: ['invalid Volcengine speedRatio "0x1"'] }],
  ] as const)("parses %s=%s without mutating prior overrides", (key, value, expected) => {
    const currentOverrides = Object.freeze({ voice: "retained", speedRatio: 0.75 });
    const result = provider.parseDirectiveToken?.({
      key,
      value,
      currentOverrides,
      policy: directivePolicy,
    });
    expect(result).toEqual({ handled: true, ...expected });
  });
});
