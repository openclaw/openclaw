import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";
import { createClosedChunkStream } from "../test-support/streaming-error-response.js";

const transcodeMock = vi.hoisted(() => vi.fn());
const profileFixture = vi.hoisted(() =>
  vi.fn<() => { voice?: string; outputFormat?: "mp3" | "wav" } | undefined>(),
);

vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    get XIAOMI_SPEECH_DEFAULTS() {
      return { ...actual.XIAOMI_SPEECH_DEFAULTS, ...profileFixture() };
    },
  };
});

// mock-isolation: Capture speech transcoding without invoking ffmpeg.
vi.mock("openclaw/plugin-sdk/media-runtime", () => ({ transcodeAudioBufferToOpus: transcodeMock }));

import capabilityCatalog from "./capability-catalog.js";
import { buildXiaomiSpeechProvider } from "./speech-provider.js";

const provider = buildXiaomiSpeechProvider();
const synthesize = (overrides: Partial<SpeechSynthesisRequest> = {}) =>
  provider.synthesize({
    text: "Hello from OpenClaw.",
    cfg: {},
    providerConfig: { apiKey: "sk-test" },
    target: "audio-file",
    timeoutMs: 30000,
    ...overrides,
  });

function mockResponse(data?: string) {
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    Response.json({ choices: [{ message: data ? { audio: { data } } : {} }] }),
  );
}
const mockAudioResponse = (audio = "fake-mp3-audio") =>
  mockResponse(Buffer.from(audio).toString("base64"));
const requestInit = () => vi.mocked(globalThis.fetch).mock.calls[0]?.[1];
const resolveConfig = (providers: Record<string, unknown>) =>
  provider.resolveConfig!({ rawConfig: { providers }, cfg: {}, timeoutMs: 30000 });

it.each([
  [
    { xiaomi: { baseUrl: "https://a.test/", modelId: "custom", speakerVoice: "Chloe" } },
    { baseUrl: "https://a.test", model: "custom", voice: "Chloe" },
  ],
  [{ mimo: { voiceId: "default_zh" } }, { voice: "default_zh" }],
])("resolves provider config aliases %#", (providers, expected) => {
  expect(resolveConfig(providers)).toMatchObject(expected);
});

const policy = createSpeechDirectivePolicy();
const parse = (key: string, value: string) => provider.parseDirectiveToken!({ key, value, policy });
const expectOverride = (key: string, value: string) =>
  expect(parse(key, value)).toEqual({ handled: true, overrides: { [key]: value } });

it("handles voice, model, style, and format tokens", () => {
  expectOverride("voice", "default_en");
  expectOverride("model", "mimo-v2.5-tts");
  expectOverride("style", "whispered");
  expectOverride("format", "wav");
});

it("warns on invalid format", () => {
  expect(parse("format", "ogg")).toMatchObject({ handled: true, warnings: [expect.any(String)] });
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  transcodeMock.mockReset();
  profileFixture.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("uses the generated voice on the wire without changing the advertised voices", async () => {
  vi.stubEnv("XIAOMI_TTS_VOICE", "");
  profileFixture.mockReturnValue({ voice: "fixture-voice" });
  mockAudioResponse();
  await synthesize({ providerConfig: { apiKey: "sk-test", model: "mimo-v2.5-tts" } });
  expect(JSON.parse(requestInit()!.body as string).audio.voice).toBe("fixture-voice");
  expect(provider.voices).not.toContain("fixture-voice");
});

it("keeps capability listing, the MiMo alias, and absent optional speech hooks", async () => {
  const voices = ["mimo_default", "default_zh", "default_en", "Mia", "Chloe", "Milo", "Dean"];
  expect(capabilityCatalog.speechProviders.map(({ id, aliases }) => ({ id, aliases }))).toEqual([
    { id: "xiaomi", aliases: ["mimo"] },
  ]);
  expect(provider.defaultModel).toBe("mimo-v2.5-tts");
  expect(provider.models).toEqual(["mimo-v2.5-tts", "mimo-v2.5-tts-voicedesign"]);
  expect(provider.voices).toEqual(voices);
  expect(await provider.listVoices!({})).toEqual(voices.map((id) => ({ id, name: id })));
  expect(provider.resolveTalkConfig).toBeUndefined();
  expect(provider.resolveTalkOverrides).toBeUndefined();
  expect(provider.streamSynthesize).toBeUndefined();
  expect(provider.synthesizeTelephony).toBeUndefined();
});

it.each([
  [{}, "", {}, "mimo_default"],
  [{ xiaomi: { voice: "  " } }, "  ", { voice: " " }, "mimo_default"],
  [{ mimo: { voiceId: "default_zh" } }, "", {}, "default_zh"],
  [{ xiaomi: {}, mimo: { voice: "Mia" } }, "", {}, "mimo_default"],
  [{}, "  default_en  ", {}, "default_en"],
  [{ xiaomi: { voice: "Chloe" } }, "Mia", {}, "Chloe"],
  [{ xiaomi: { voice: "Chloe" } }, "Mia", { voiceId: "Milo" }, "Milo"],
  [{ xiaomi: { speakerVoiceId: "Dean", voice: "Chloe" } }, "Mia", {}, "Dean"],
  [
    { xiaomi: { voice: "Chloe" } },
    "Mia",
    { speakerVoice: "Dean", speakerVoiceId: "Milo", voice: "default_en", voiceId: "default_zh" },
    "Dean",
  ],
] as const)(
  "preserves voice precedence at the request boundary %#",
  async (providers, envVoice, overrides, voice) => {
    for (const name of ["XIAOMI_BASE_URL", "XIAOMI_TTS_MODEL", "XIAOMI_TTS_FORMAT"]) {
      vi.stubEnv(name, "");
    }
    vi.stubEnv("XIAOMI_TTS_VOICE", envVoice);
    const before = structuredClone({ providers, overrides });
    const config = { ...resolveConfig(providers), apiKey: "sk-test" };
    const configBefore = structuredClone(config);
    mockAudioResponse();
    const result = await synthesize({ providerConfig: config, providerOverrides: overrides });
    expect(JSON.parse(requestInit()!.body as string)).toEqual({
      model: "mimo-v2.5-tts",
      messages: [{ role: "assistant", content: "Hello from OpenClaw." }],
      audio: { format: "mp3", voice },
    });
    expect(result).toEqual({
      audioBuffer: Buffer.from("fake-mp3-audio"),
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: false,
    });
    expect({ providers, overrides }).toEqual(before);
    expect(config).toEqual(configBefore);
  },
);

it.each([
  [{}, "", {}, "wav"],
  [{ xiaomi: {}, mimo: { format: "mp3" } }, "", {}, "wav"],
  [{ mimo: { format: " MP3 " } }, "wav", {}, "mp3"],
  [{ xiaomi: { format: " " } }, " Mp3 ", { format: "opus" }, "mp3"],
  [{ xiaomi: { format: "ogg" } }, "flac", { format: " " }, "wav"],
  [{ xiaomi: { format: "wav" } }, "mp3", {}, "wav"],
  [{ xiaomi: { format: "wav" } }, "wav", { format: " MP3 " }, "mp3"],
] as const)(
  "preserves format precedence over the generated WAV default %#",
  async (providers, envFormat, overrides, format) => {
    for (const name of ["XIAOMI_BASE_URL", "XIAOMI_TTS_MODEL", "XIAOMI_TTS_VOICE"]) {
      vi.stubEnv(name, "");
    }
    vi.stubEnv("XIAOMI_TTS_FORMAT", envFormat);
    profileFixture.mockReturnValue({ outputFormat: "wav" });
    mockAudioResponse("fixture-audio");
    const result = await synthesize({
      providerConfig: { ...resolveConfig(providers), apiKey: "sk-test" },
      providerOverrides: overrides,
    });
    expect(JSON.parse(requestInit()!.body as string).audio).toEqual({
      format,
      voice: "mimo_default",
    });
    expect(result).toEqual({
      audioBuffer: Buffer.from("fixture-audio"),
      outputFormat: format,
      fileExtension: `.${format}`,
      voiceCompatible: false,
    });
    expect(transcodeMock).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "mimo-v2.5-tts-voicedesign",
    undefined,
    undefined,
    "Warm, natural, and friendly voice with clear pronunciation and conversational pacing.",
  ],
  ["mimo-v2.5-tts-voicedesign", "Slow", undefined, "Slow"],
  ["mimo-v2.5-tts-voicedesign", "Slow", "Quiet", "Quiet"],
  ["mimo-v2.5-tts", undefined, undefined, undefined],
  ["mimo-v2.5-tts-voicedesign-preview", undefined, undefined, undefined],
  ["mimo-v2.5-tts", undefined, "Quiet", "Quiet"],
] as const)(
  "serializes the complete style and audio request for %s %#",
  async (model, style, override, expected) => {
    mockAudioResponse();
    await synthesize({
      providerConfig: { apiKey: "sk-test", model, style, format: "wav", voice: "Mia" },
      providerOverrides: { style: override },
    });
    expect(requestInit()!.body).toBe(
      JSON.stringify({
        model,
        messages: [
          ...(expected === undefined ? [] : [{ role: "user", content: expected }]),
          { role: "assistant", content: "Hello from OpenClaw." },
        ],
        audio:
          model === "mimo-v2.5-tts-voicedesign"
            ? { format: "wav" }
            : { format: "wav", voice: "Mia" },
      }),
    );
  },
);

it.each([
  [{}, "wav"],
  [{ format: "mp3" }, "mp3"],
] as const)("converts the voice design wire format to Opus %#", async (overrides, format) => {
  vi.stubEnv("XIAOMI_BASE_URL", "");
  vi.stubEnv("XIAOMI_TTS_FORMAT", "");
  profileFixture.mockReturnValue({ outputFormat: "wav" });
  mockAudioResponse("fixture-audio");
  transcodeMock.mockResolvedValueOnce(Buffer.from("fixture-opus"));
  const result = await synthesize({
    target: "voice-note",
    providerConfig: { apiKey: "sk-test", model: "mimo-v2.5-tts-voicedesign" },
    providerOverrides: overrides,
  });
  expect(JSON.parse(requestInit()!.body as string).audio).toEqual({ format });
  expect(transcodeMock).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      audioBuffer: Buffer.from("fixture-audio"),
      inputExtension: format,
      timeoutMs: 30000,
    }),
  );
  expect(result).toEqual({
    audioBuffer: Buffer.from("fixture-opus"),
    outputFormat: "opus",
    fileExtension: ".opus",
    voiceCompatible: true,
  });
});

it.each(["audio-file", "voice-note"] as const)("synthesizes %s", async (target) => {
  const voiceNote = target === "voice-note";
  mockAudioResponse(voiceNote ? "fake-wav-audio" : "fake-mp3-audio");
  if (voiceNote) {
    transcodeMock.mockResolvedValueOnce(Buffer.from("fake-opus-audio"));
  }
  const mockFetch = vi.mocked(globalThis.fetch);
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
  const result = await synthesize({
    target,
    timeoutMs: voiceNote ? 30000 : MAX_TIMER_TIMEOUT_MS + 1_000_000,
    providerConfig: voiceNote
      ? { apiKey: "sk-test", model: "mimo-v2.5-tts-voicedesign", format: "wav" }
      : { apiKey: "sk-test", model: "mimo-v2.5-tts", voice: "default_en", style: "Bright." },
  });
  const outputFormat = voiceNote ? "opus" : "mp3";
  expect(
    timeoutSpy.mock.calls.some(([, delay]) => delay === (voiceNote ? 30000 : MAX_TIMER_TIMEOUT_MS)),
  ).toBe(true);
  expect(result).toEqual({
    outputFormat,
    fileExtension: `.${outputFormat}`,
    voiceCompatible: voiceNote,
    audioBuffer: Buffer.from(voiceNote ? "fake-opus-audio" : "fake-mp3-audio"),
  });
  const [url, init] = mockFetch.mock.calls[0] ?? [];
  expect(url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
  expect(init?.headers).toEqual({
    "api-key": "sk-test",
    "Content-Type": "application/json",
  });
  expect(JSON.parse(init!.body as string)).toEqual({
    model: voiceNote ? "mimo-v2.5-tts-voicedesign" : "mimo-v2.5-tts",
    messages: [
      { role: "user", content: voiceNote ? expect.stringContaining("natural") : "Bright." },
      { role: "assistant", content: "Hello from OpenClaw." },
    ],
    audio: voiceNote ? { format: "wav" } : { format: "mp3", voice: "default_en" },
  });
});

it("rejects blank keys before building request credentials", async () => {
  vi.stubEnv("XIAOMI_API_KEY", "   ");
  await expect(synthesize({ providerConfig: { apiKey: "   " } })).rejects.toThrow(
    "Xiaomi API key missing",
  );
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("trims a padded environment key before building the credential header", async () => {
  vi.stubEnv("XIAOMI_API_KEY", "  fake  ");
  mockAudioResponse();
  await synthesize({ providerConfig: {} });
  expect(new Headers(requestInit()?.headers).get("api-key")).toBe("fake");
});

it("masks the request key while preserving the native refusal and retry details", async () => {
  const key = "A1b2C3_native_speech_fixture_D4e5F6";
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    Response.json(
      { error: { message: `Request refused ${key}; check account access.`, code: "denied" } },
      { status: 403, headers: { "retry-after": "2" } },
    ),
  );
  await expect(synthesize({ providerConfig: { apiKey: key } })).rejects.toMatchObject({
    message: "Xiaomi TTS API error (403): Request refused ***; check account access. [code=denied]",
    statusCode: 403,
    code: "denied",
    retryAfterMs: 2000,
  });
  expect(new Headers(requestInit()?.headers).get("api-key")).toBe(key);
});

it.each([
  ["missing", "Xiaomi TTS API returned no audio data"],
  ["malformed", "Xiaomi TTS API returned malformed base64 audio data"],
  ["oversized", "Xiaomi TTS API: JSON response exceeds 16777216 bytes"],
])("rejects %s audio", async (kind, error) => {
  if (kind === "oversized") {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(createClosedChunkStream([new Uint8Array(16 * 1024 * 1024), new Uint8Array(1)])),
    );
  } else {
    mockResponse(kind === "malformed" ? "ZE==" : undefined);
  }
  await expect(synthesize()).rejects.toThrow(error);
});
