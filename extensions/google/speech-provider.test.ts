import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  requireFirstPostJsonRecordRequest,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech-core";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";

const profileFormat = vi.hoisted(() => vi.fn<() => "opus" | undefined>());
vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    get GOOGLE_SPEECH_DEFAULTS() {
      const defaults = actual.GOOGLE_SPEECH_DEFAULTS;
      return { ...defaults, outputFormat: profileFormat() ?? defaults.outputFormat };
    },
  };
});

const transcode = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/media-runtime").transcodeAudioBufferToOpus>(),
);
vi.mock("openclaw/plugin-sdk/media-runtime", async () => ({
  canonicalizeBase64: (await import("@openclaw/media-core/base64")).canonicalizeBase64,
  transcodeAudioBufferToOpus: transcode,
}));
const { assertOkOrThrowProviderErrorMock, postJsonRequestMock: post } = getProviderHttpMocks();
let provider: ReturnType<typeof import("./speech-provider.js").buildGoogleSpeechProvider>;
beforeAll(async () => {
  provider = (await import("./speech-provider.js")).buildGoogleSpeechProvider();
});
installProviderHttpMockCleanup();

const PCM = Buffer.from([1, 0, 2, 0]);
const MODEL = "gemini-3.8-flash-tts";
const LEGACY = "gemini-3.1-flash-tts-preview";
const SPEAKERS = [
  { speaker: "Puck", voice: "Puck" },
  { speaker: "Kore", voice: "Kore" },
];
const DIALOGUE = { apiKey: "test-key", model: MODEL, speakers: SPEAKERS };
const PROFILE = [
  "Synthesize speech from the TRANSCRIPT section only. Use the other sections only",
  "as performance direction. Do not read section titles, notes, labels, or",
  "configuration aloud.",
  "",
  "# AUDIO PROFILE: Alfred",
  "",
  "### DIRECTOR'S NOTES",
  "Provider notes:",
  "Keep a close-mic feel.",
  "",
  "### TRANSCRIPT",
].join("\n");
function request(overrides: Partial<SpeechSynthesisRequest> = {}): SpeechSynthesisRequest {
  return {
    text: "hello",
    cfg: {},
    providerConfig: { apiKey: "google-test-key" },
    target: "audio-file",
    timeoutMs: 10_000,
    ...overrides,
  };
}
function synthesize(overrides: Partial<SpeechSynthesisRequest> = {}) {
  return provider.synthesize(request(overrides));
}
function googleConfig(google: { apiKey?: string; baseUrl: string }): SpeechSynthesisRequest["cfg"] {
  return { models: { providers: { google: { models: [], ...google } } } };
}
function audioStep(data: string, mime_type = "audio/l16") {
  return { type: "model_output", content: [{ type: "audio", mime_type, data }] };
}
function audioResponse(audio: Buffer | string = PCM) {
  const data = typeof audio === "string" ? audio : audio.toString("base64");
  const inlineData = { mimeType: "audio/L16;codec=pcm;rate=24000", data };
  return Response.json({
    steps: [audioStep(data)],
    candidates: [{ content: { parts: [{ inlineData }] } }],
  });
}
function responseResult(response: Response) {
  return { response, release: vi.fn(async () => {}) };
}
function responseOnce(response: Response) {
  const result = responseResult(response);
  post.mockResolvedValueOnce(result);
  return result.release;
}
function jsonStream(source: UnderlyingDefaultSource<Uint8Array>) {
  return new Response(new ReadableStream(source), {
    headers: { "content-type": "application/json" },
  });
}
function recorded(): Record<string, unknown> {
  const actual = requireFirstPostJsonRecordRequest(post, "Google TTS request");
  return {
    ...actual,
    headers:
      actual.headers instanceof Headers ? Object.fromEntries(actual.headers) : actual.headers,
  };
}
function speechContent(text: string, speaker: string, style?: string) {
  return {
    type: "text",
    text,
    annotations: [{ type: "speech_metadata", speaker, ...(style ? { style } : {}) }],
  };
}
function legacyBody(text: string, voiceName: string) {
  return {
    contents: [{ role: "user", parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
    },
  };
}
function expectInteractions(
  content: unknown[],
  speechConfig: unknown,
  fields: Record<string, unknown> = {},
) {
  expect(recorded()).toMatchObject({
    url: "https://generativelanguage.googleapis.com/v1beta/interactions",
    body: {
      input: [{ type: "user_input", content }],
      generation_config: { speech_config: speechConfig },
      ...fields,
    },
  });
}
function config(overrides: SpeechSynthesisRequest["providerConfig"]) {
  return { apiKey: "google-test-key", ...overrides };
}
function telephony(overrides: Partial<SpeechSynthesisRequest> = {}) {
  return provider.synthesizeTelephony?.(request(overrides));
}
function prepare(text: string, providerConfig: SpeechSynthesisRequest["providerConfig"]) {
  return provider.prepareSynthesis?.({
    ...request({ text }),
    providerConfig,
    persona: { id: "alfred", label: "Alfred" },
  });
}
async function expectRetry(overrides: Partial<SpeechSynthesisRequest> = {}) {
  const result = await synthesize(overrides);
  expect(post).toHaveBeenCalledTimes(2);
  expect(result.audioBuffer.subarray(44)).toEqual(PCM);
}

beforeEach(() => {
  post.mockImplementation(async () => responseResult(audioResponse()));
});
afterEach(() => {
  vi.unstubAllEnvs();
  transcode.mockReset();
  profileFormat.mockReset();
});
afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/media-runtime");
  vi.doUnmock("./model-profiles/speech.generated.js");
  vi.resetModules();
});

it.each([LEGACY, MODEL])("preserves voice defaults and precedence through %s", async (model) => {
  const cases = [
    { settings: {}, overrides: undefined, voice: "Kore" },
    { settings: { voiceName: "  " }, overrides: undefined, voice: "Kore" },
    { settings: { voiceName: "  ", voice: "Puck" }, overrides: undefined, voice: "Kore" },
    { settings: { voice: " Leda " }, overrides: undefined, voice: "Leda" },
    { settings: { voiceName: " Aoede ", voice: "Puck" }, overrides: undefined, voice: "Aoede" },
    { settings: { voiceName: "Puck" }, overrides: { voiceName: " Aoede " }, voice: "Aoede" },
    { settings: { voiceName: "Puck" }, overrides: { voice: " Leda " }, voice: "Leda" },
    { settings: { voiceName: "Puck" }, overrides: { voiceName: "  " }, voice: "Puck" },
    {
      settings: { voiceName: "Puck" },
      overrides: { voiceName: "  ", voice: "Leda" },
      voice: "Puck",
    },
  ];
  expect(provider.id).toBe("google");
  expect(provider.defaultModel).toBe(LEGACY);
  for (const { settings, overrides, voice } of cases) {
    post.mockClear();
    const result = await synthesize({
      providerConfig: config({ model, ...settings }),
      providerOverrides: overrides,
    });
    if (model === MODEL) {
      expectInteractions([{ type: "text", text: "hello" }], [{ voice }], {
        model,
        store: false,
        response_format: { type: "audio", mime_type: "audio/l16", sample_rate: 24_000 },
      });
    } else {
      expect(recorded()).toMatchObject({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${LEGACY}:generateContent`,
        body: legacyBody("hello", voice),
      });
    }
    expect(result).toMatchObject({
      outputFormat: "wav",
      fileExtension: ".wav",
      voiceCompatible: false,
    });
    expect(result.audioBuffer.subarray(44)).toEqual(PCM);
    expect(post).toHaveBeenCalledOnce();
  }
});

it.each([
  { base: undefined, talk: undefined, request: undefined, voice: "Kore" },
  { base: "Puck", talk: undefined, request: undefined, voice: "Puck" },
  { base: "Puck", talk: "  ", request: "  ", voice: "Puck" },
  { base: "Puck", talk: " Leda ", request: undefined, voice: "Leda" },
  { base: "Puck", talk: "Leda", request: " Aoede ", voice: "Aoede" },
])("preserves Talk voice precedence ($base, $talk, $request)", async (voices) => {
  const talkProviderConfig = { voiceId: voices.talk, modelId: "google/gemini-3.1-flash-tts" };
  const providerConfig = provider.resolveTalkConfig?.({
    cfg: {},
    baseTtsConfig: { providers: { google: config({ voiceName: voices.base }) } },
    talkProviderConfig,
    timeoutMs: 10_000,
  });
  expect(providerConfig).toBeDefined();
  const providerOverrides = provider.resolveTalkOverrides?.({
    talkProviderConfig,
    params: { voiceId: voices.request, modelId: "  " },
  });
  await synthesize({ providerConfig: providerConfig!, providerOverrides });
  expect(recorded()).toMatchObject({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${LEGACY}:generateContent`,
    body: legacyBody("hello", voices.voice),
  });
  expect(post).toHaveBeenCalledOnce();
});

it("keeps the default voice across Opus and telephony delivery", async () => {
  transcode.mockResolvedValueOnce(Buffer.from("fixture-opus"));
  const voiceNote = await synthesize({ target: "voice-note" });
  expect(recorded().body).toEqual(legacyBody("hello", "Kore"));
  expect(voiceNote).toEqual({
    audioBuffer: Buffer.from("fixture-opus"),
    outputFormat: "opus",
    fileExtension: ".opus",
    voiceCompatible: true,
  });
  expect(transcode).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ inputExtension: "wav", timeoutMs: 10_000 }),
  );
  post.mockClear();
  expect(await telephony()).toEqual({
    audioBuffer: PCM,
    outputFormat: "pcm",
    sampleRate: 24_000,
  });
  expect(recorded().body).toEqual(legacyBody("hello", "Kore"));
  expect(post).toHaveBeenCalledOnce();
});

it.each([LEGACY, MODEL])("applies an Opus playback profile after decoding %s", async (model) => {
  const providerConfig = config({ model });
  const reference = await synthesize({ providerConfig });
  const body = recorded().body;
  expect(reference.audioBuffer.subarray(44)).toEqual(PCM);
  expect(transcode).not.toHaveBeenCalled();
  profileFormat.mockReturnValue("opus");
  const audioBuffer = Buffer.from("converted");
  for (const target of ["audio-file", "voice-note"] as const) {
    post.mockClear();
    transcode.mockClear().mockResolvedValueOnce(audioBuffer);
    expect(await synthesize({ providerConfig, target })).toEqual({
      audioBuffer,
      outputFormat: "opus",
      fileExtension: ".opus",
      voiceCompatible: target === "voice-note",
    });
    expect(transcode).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputExtension: "wav",
        audioBuffer: reference.audioBuffer,
        timeoutMs: 10_000,
      }),
    );
    expect(post).toHaveBeenCalledOnce();
    expect(recorded().body).toEqual(body);
  }
  transcode.mockClear();
  expect(await synthesize({ providerConfig, target: "telephony" })).toEqual(reference);
  expect(await telephony({ providerConfig })).toEqual({
    audioBuffer: PCM,
    outputFormat: "pcm",
    sampleRate: 24_000,
  });
  expect(transcode).not.toHaveBeenCalled();
});

it("preserves prototype-like model IDs through synthesis", async () => {
  await synthesize({ providerConfig: config({ model: "google/__proto__" }) });
  expect(recorded()).toMatchObject({
    url: "https://generativelanguage.googleapis.com/v1beta/models/__proto__:generateContent",
  });
});

it("decodes URL-safe Gemini audio as WAV and preserves audio tags", async () => {
  const pcm = Buffer.from([0xfb, 0xff, 8, 0, 9, 0, 10, 0]);
  post.mockImplementation(async () => responseResult(audioResponse(pcm.toString("base64url"))));
  const result = await synthesize({
    text: "[whispers] The door is open.",
    timeoutMs: 12_345,
    providerConfig: config({
      model: "google/gemini-3.1-flash-tts",
      voiceName: "Puck",
    }),
  });
  const actual = recorded();
  expect(actual).toMatchObject({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${LEGACY}:generateContent`,
    timeoutMs: 12_345,
    headers: { "x-goog-api-key": "google-test-key" },
  });
  expect(actual.body).toEqual(legacyBody("[whispers] The door is open.", "Puck"));
  expect(result).toMatchObject({
    outputFormat: "wav",
    fileExtension: ".wav",
    voiceCompatible: false,
  });
  expect(result.audioBuffer.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(result.audioBuffer.subarray(8, 12).toString("ascii")).toBe("WAVE");
  expect(result.audioBuffer.readUInt32LE(24)).toBe(24_000);
  expect(result.audioBuffer.subarray(44)).toEqual(pcm);
  expect(transcode).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
});

it.each(["oversized", "malformed"])(
  "releases %s JSON without resubmitting synthesis",
  async (kind) => {
    const cancel = vi.fn();
    const response =
      kind === "oversized"
        ? jsonStream({
            start(controller) {
              controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
            },
            cancel,
          })
        : new Response("{ nope", { headers: { "content-type": "application/json" } });
    if (kind === "oversized") {
      Object.defineProperty(response, "json", {
        value: async () => {
          throw new Error("unbounded json reader was used");
        },
      });
    }
    const release = responseOnce(response);
    await expect(synthesize({ timeoutMs: 12_000 })).rejects.toThrow(
      kind === "oversized"
        ? "Google TTS response: JSON response exceeds 16777216 bytes"
        : "Google TTS response: malformed JSON response",
    );
    if (kind === "oversized") {
      expect(cancel).toHaveBeenCalledOnce();
    }
    expect(release).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
  },
);

it("renders deterministic audio-profile prompts idempotently", async () => {
  const providerConfig = {
    model: LEGACY,
    promptTemplate: "audio-profile-v1",
    personaPrompt: "Keep a close-mic feel.",
  };
  const prepared = await prepare("[whispers] The door is open.", providerConfig);
  expect(prepared?.text).toBe(`${PROFILE}\n[whispers] The door is open.`);
  expect(await prepare(`${PROFILE}\n[whispers] The door is open.`, providerConfig)).toBeUndefined();
});

it.each<[string, () => Response | Error]>([
  [
    "missing audio",
    () => Response.json({ candidates: [{ content: { parts: [{ text: "not audio" }] } }] }),
  ],
  ["HTTP 503", () => new Response("unavailable", { status: 503 })],
  [
    "body socket failure",
    () =>
      jsonStream({
        start(controller) {
          controller.error(
            new TypeError("terminated", {
              cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
            }),
          );
        },
      }),
  ],
  ["aborted fetch", () => Object.assign(new Error("aborted"), { name: "AbortError" })],
])("retries once after %s", async (_label, makeFailure) => {
  const failure = makeFailure();
  let release: ReturnType<typeof responseOnce> | undefined;
  if (failure instanceof Error) {
    post.mockRejectedValueOnce(failure);
  } else {
    if (!failure.ok) {
      assertOkOrThrowProviderErrorMock.mockRejectedValueOnce(new Error("Google TTS failed (503)"));
    }
    release = responseOnce(failure);
  }
  await expectRetry({ timeoutMs: 5_000 });
  if (release) {
    expect(release).toHaveBeenCalledOnce();
  }
});

it("rejects base64 with non-canonical pad bits", async () => {
  post.mockImplementation(async () => responseResult(audioResponse("ZE==")));
  await expect(synthesize({ timeoutMs: 5_000 })).rejects.toThrow(
    "Google TTS response returned malformed base64 audio data",
  );
  expect(post).toHaveBeenCalledOnce();
});

it("synthesizes Opus voice notes with GEMINI_API_KEY and the configured base URL", async () => {
  vi.stubEnv("GEMINI_API_KEY", "env-google-key");
  transcode.mockResolvedValueOnce(Buffer.from("google-opus"));
  expect(await provider.isConfiguredAsync?.({ providerConfig: {}, timeoutMs: 1 })).toBe(true);
  const result = await synthesize({
    providerConfig: {},
    target: "voice-note",
    timeoutMs: 12_345,
    cfg: googleConfig({ baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" }),
  });
  expect(recorded()).toMatchObject({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${LEGACY}:generateContent`,
    headers: { "x-goog-api-key": "env-google-key" },
  });
  expect(transcode).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ inputExtension: "wav", timeoutMs: 12_345 }),
  );
  expect(result).toEqual({
    audioBuffer: Buffer.from("google-opus"),
    outputFormat: "opus",
    fileExtension: ".opus",
    voiceCompatible: true,
  });
});

it.each(["literal", "profile", "different-route"])(
  "resolves the Models %s key for speech",
  async (source) => {
    await withOpenClawTestState({}, async (state) => {
      const cfg = googleConfig({
        apiKey: source === "literal" ? "model-provider-google-key" : "google:selected",
        baseUrl: "https://generativelanguage.googleapis.com",
      });
      await state.writeConfig(cfg);
      if (source !== "literal") {
        await state.writeAuthProfiles(
          {
            version: 1,
            profiles: {
              "google:selected": {
                type: "api_key",
                provider: "google",
                key: "model-provider-google-key",
              },
            },
          },
          "speaker",
        );
      }
      const context = {
        cfg,
        providerConfig: {},
        agentDir: state.agentDir("speaker"),
        timeoutMs: 1,
      };
      expect(await provider.isConfiguredAsync?.(context)).toBe(true);
      await synthesize({
        ...context,
        ...(source === "different-route"
          ? { providerConfig: { baseUrl: "https://generativelanguage.googleapis.com/other" } }
          : {}),
      });
      expect(recorded().headers).toMatchObject({
        "x-goog-api-key":
          source === "different-route" ? "google:selected" : "model-provider-google-key",
      });
    });
  },
);

it("returns telephony PCM with per-call voice, model and profile overrides", async () => {
  const result = await telephony({
    providerConfig: config({
      model: "google/gemini-3.1-flash-tts",
      voice: "Kore",
      audioProfile: "Speak calmly.",
      speakerName: "Default speaker",
    }),
    providerOverrides: {
      model: "google/gemini-3.1-pro-tts",
      voiceName: "Puck",
      audioProfile: "  Speak brightly.  ",
      speakerName: "  Override speaker  ",
    },
  });
  expect(recorded()).toMatchObject({
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-tts:generateContent",
  });
  expect(recorded().body).toEqual(
    legacyBody("Speak brightly.\n\nSpeaker name: Override speaker\n\nhello", "Puck"),
  );
  expect(result).toEqual({ audioBuffer: PCM, outputFormat: "pcm", sampleRate: 24_000 });
});

it("resolves provider config and directive overrides", () => {
  const settings = {
    apiKey: "configured-key",
    audioProfile: "Speak warmly.",
    speakerName: "Narrator",
  };
  expect(
    provider.resolveConfig?.({
      cfg: {},
      rawConfig: {
        providers: { google: { ...settings, model: `google/${LEGACY}`, voice: "Leda" } },
      },
      timeoutMs: 1,
    }),
  ).toEqual({
    ...settings,
    baseUrl: undefined,
    model: LEGACY,
    voiceName: "Leda",
  });
  const policy = createSpeechDirectivePolicy();
  expect(provider.parseDirectiveToken?.({ key: "google_voice", value: "Aoede", policy })).toEqual({
    handled: true,
    overrides: { voiceName: "Aoede" },
  });
  expect(provider.parseDirectiveToken?.({ key: "google_model", value: LEGACY, policy })).toEqual({
    handled: true,
    overrides: { model: LEGACY },
  });
});

it("propagates HTTP failures unchanged and releases the response", async () => {
  const error = new Error("quota exceeded");
  assertOkOrThrowProviderErrorMock.mockRejectedValue(error);
  const result = responseResult(new Response(null, { status: 429 }));
  post.mockResolvedValue(result);
  await expect(synthesize()).rejects.toBe(error);
  expect(result.release).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledOnce();
});

it("redacts the active request credential from speech errors", async () => {
  const credential = "fixture-google-speech-credential";
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/provider-http")>(
    "openclaw/plugin-sdk/provider-http",
  );
  await assertOkOrThrowProviderErrorMock.withImplementation(
    actual.assertOkOrThrowProviderError,
    async () => {
      post.mockResolvedValue(
        responseResult(
          Response.json({ error: { message: `Rejected ${credential}` } }, { status: 400 }),
        ),
      );
      const failure = synthesize({ providerConfig: { apiKey: credential } });
      await expect(failure).rejects.toMatchObject({ status: 400, statusCode: 400 });
      await expect(failure).rejects.not.toThrow(credential);
      expect(post).toHaveBeenCalledOnce();
    },
  );
});

it("sends Gemini 3.8 style as metadata and preserves the transcript verbatim", async () => {
  const text = "[whispers] Status.";
  const model = "gemini-3.8-flash-lite-tts";
  expect(
    await prepare(text, {
      model,
      promptTemplate: "audio-profile-v1",
      personaPrompt: "Soft.",
    }),
  ).toBeUndefined();
  await synthesize({
    text,
    providerConfig: config({
      model,
      audioProfile: "  Calm.  ",
      speakerName: "  Alex  ",
      personaPrompt: "  Soft.  ",
    }),
  });
  expectInteractions([speechContent(text, "Alex", "Calm.\n\nSoft.")], [{ voice: "Kore" }], {
    model,
    store: false,
    response_format: { type: "audio", mime_type: "audio/l16", sample_rate: 24_000 },
  });
  expect(JSON.stringify(recorded())).not.toMatch(/Alfred|Speaker name|Persona/u);
});

it("extracts the wrapped transcript without stripping a marker in its text", async () => {
  const text = "Before the marker. ### TRANSCRIPT After the marker.";
  const prepared = await prepare(`${PROFILE}\n${text}`, { model: MODEL });
  expect(prepared?.text).toBe(text);
});

it("fails closed for unsupported Gemini 3.8 model ids", async () => {
  await expect(
    synthesize({
      providerConfig: config({ model: "gemini-3.8-flash-tts-preview" }),
      timeoutMs: 1_000,
    }),
  ).rejects.toThrow(/Interactions API/u);
  expect(post).not.toHaveBeenCalled();
});

it("strips the Gemini 3.8 WAV container for telephony", async () => {
  const wav = Buffer.from(
    "UklGRigAAABXQVZFZm10IBAAAAABAAEAAAAAAAAAAAAAAAAAZGF0YQQAAAABAAIA",
    "base64",
  );
  post.mockImplementation(async () =>
    responseResult(Response.json({ steps: [audioStep(wav.toString("base64"), "audio/wav")] })),
  );
  expect(await telephony({ providerConfig: config({ model: MODEL }) })).toEqual({
    audioBuffer: PCM,
    outputFormat: "pcm",
    sampleRate: 24_000,
  });
});

it("sends compact and spaced labels as two styled conversational speakers", async () => {
  await synthesize({
    text: "Puck:On. <laugh> Opened.\nKore: Waiting.",
    providerConfig: {
      ...DIALOGUE,
      audioProfile: "Keep it brief.",
      speakers: [
        { ...SPEAKERS[0], style: "bright" },
        { ...SPEAKERS[1], style: "whispered" },
      ],
    },
  });
  expectInteractions(
    [
      speechContent("On. <laugh> Opened.", "Puck", "bright\n\nKeep it brief."),
      speechContent("Waiting.", "Kore", "whispered\n\nKeep it brief."),
    ],
    { mode: "conversational", speakers: SPEAKERS },
    { model: MODEL, store: false },
  );
});

it("keeps an unlabeled transcript on the single-voice path", async () => {
  await synthesize({ text: "One voice.", providerConfig: { ...DIALOGUE, voiceName: "Leda" } });
  expectInteractions([{ type: "text", text: "One voice." }], [{ voice: "Leda" }]);
  expect(JSON.stringify(recorded())).not.toContain("annotations");
});

it("rejects a two-speaker dialogue on Gemini 3.1 preview TTS", async () => {
  await expect(
    synthesize({
      text: "Puck: Hello.\nKore: Hello.",
      providerConfig: { ...DIALOGUE, model: LEGACY },
      timeoutMs: 1_000,
    }),
  ).rejects.toThrow(/gemini-3\.8-flash-tts/u);
  expect(post).not.toHaveBeenCalled();
});

it.each([
  ["Intro: Agenda\nPuck: Hello.\nKore: Hi.", "Intro: Agenda Hello.", "Hi."],
  ["Puck: Hello.\nAlice: Hi.\nKore: Waiting.", "Hello. Alice: Hi.", "Waiting."],
])("speaks unconfigured labels in %s", async (text, spoken, reply) => {
  await synthesize({ text, providerConfig: DIALOGUE });
  expectInteractions([speechContent(spoken, "Puck"), speechContent(reply, "Kore")], {
    speakers: SPEAKERS,
  });
});

it.each(["voice", "voiceid", "voice_id"])(
  "parses %s directive alias for Google voiceName",
  async (key) => {
    const parsed = provider.parseDirectiveToken?.({
      key,
      value: "Aoede",
      policy: createSpeechDirectivePolicy({ allowVoice: true }),
    });
    expect(parsed).toEqual({
      handled: true,
      overrides: { voiceName: "Aoede" },
    });

    await synthesize({
      text: "Hello from Aoede.",
      providerOverrides: parsed?.overrides,
    });
    expect(recorded().body).toEqual(legacyBody("Hello from Aoede.", "Aoede"));
  },
);
