import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { EdgeTTS } from "node-edge-tts";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { buildMicrosoftSpeechProvider } from "./speech-provider.js";

const profileFixture = vi.hoisted(() =>
  vi.fn<() => { voice?: string; language?: string; outputFormat?: "mp3" | "opus" } | undefined>(),
);
vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    get MICROSOFT_SPEECH_DEFAULTS() {
      const defaults = actual.MICROSOFT_SPEECH_DEFAULTS;
      const overrides = profileFixture();
      return overrides ? { ...defaults, ...overrides } : defaults;
    },
  };
});

const audioBuffer = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const expectedAudio = {
  audioBuffer,
  outputFormat: "audio-24khz-48kbitrate-mono-mp3",
  fileExtension: ".mp3",
};
const writeAudio = async (_text: string, filePath: string) => {
  writeFileSync(filePath, audioBuffer);
};
async function* streamAudio() {
  yield audioBuffer;
}

describe("Microsoft speech synthesis", () => {
  const provider = buildMicrosoftSpeechProvider();
  const request = (
    text = "Hello",
    outputFormat = expectedAudio.outputFormat,
  ): Parameters<typeof provider.synthesize>[0] => ({
    text,
    cfg: {},
    providerConfig: { outputFormat },
    timeoutMs: 10000,
    target: "audio-file",
  });
  beforeEach(async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    return () => state.cleanup();
  });
  afterEach(() => {
    profileFixture.mockReset();
    vi.restoreAllMocks();
  });
  function synthesize(ttsPromise: typeof EdgeTTS.prototype.ttsPromise, text = "Hello") {
    vi.spyOn(EdgeTTS.prototype, "ttsPromise").mockImplementation(ttsPromise);
    return provider.synthesize(request(text));
  }

  it("sends Michelle to Edge when the voice is omitted", async () => {
    const stream = vi.spyOn(EdgeTTS.prototype, "streamAudio").mockImplementation(streamAudio);
    await expect(provider.synthesize({ ...request(), providerConfig: {} })).resolves.toMatchObject(
      expectedAudio,
    );
    expect(stream.mock.contexts[0]).toMatchObject({
      voice: "en-US-MichelleNeural",
      lang: "en-US",
    });
  });

  it("uses the profile voice for Talk and CJK detection while honoring overrides", async () => {
    profileFixture.mockReturnValue({ voice: "fixture-voice" });
    const { speechProviders } = await registerProviderPlugin({
      plugin,
      id: "microsoft",
      name: "Microsoft Speech",
    });
    const registered = requireRegisteredProvider(speechProviders, "microsoft");
    expect(registered.aliases).toEqual(["edge"]);
    const baseTtsConfig = { providers: { microsoft: { voice: " " } } };
    const context = { cfg: {}, timeoutMs: 10000 };
    expect(registered.resolveConfig?.({ ...context, rawConfig: baseTtsConfig })).toMatchObject({
      voice: "fixture-voice",
    });
    const talk = registered.resolveTalkConfig?.({
      ...context,
      baseTtsConfig,
      talkProviderConfig: { voiceId: " " },
    });
    assert(talk);
    expect(talk.voice).toBe("fixture-voice");
    const stream = vi.spyOn(EdgeTTS.prototype, "streamAudio").mockImplementation(streamAudio);
    for (const [text, providerConfig, providerOverrides, voice, lang] of [
      ["Hello", talk, {}, "fixture-voice", "en-US"],
      ["你好", talk, { voice: " " }, "zh-CN-XiaoxiaoNeural", "zh-CN"],
      ["你好", { voice: " configured " }, {}, "configured", "en-US"],
      ["你好", { voice: "configured" }, { voice: " fixture-voice " }, "fixture-voice", "en-US"],
    ] as const) {
      stream.mockClear();
      const result = await registered.synthesize({
        ...request(text),
        providerConfig,
        providerOverrides,
      });
      expect(result).toMatchObject(expectedAudio);
      expect(stream).toHaveBeenCalledExactlyOnceWith(text);
      expect(stream.mock.contexts[0]).toMatchObject({ voice, lang });
    }
  });

  it("uses the profile language while preserving Talk and CJK precedence", async () => {
    profileFixture.mockReturnValue({ language: "pt-BR" });
    const context = { cfg: {}, timeoutMs: 10000 };
    const talk = (lang: string, languageCode: string) =>
      provider.resolveTalkConfig?.({
        ...context,
        baseTtsConfig: { providers: { microsoft: { lang } } },
        talkProviderConfig: { languageCode },
      });
    expect(provider.resolveConfig?.({ ...context, rawConfig: {} })?.lang).toBe("pt-BR");
    expect(talk(" ", " ")?.lang).toBe("pt-BR");
    const configured = talk(" fr-CA ", " ");
    const explicit = talk("fr-CA", " de-DE ");
    assert(configured && explicit);
    expect(configured.lang).toBe("fr-CA");
    expect(explicit.lang).toBe("de-DE");
    const voice = "en-US-MichelleNeural";
    const stream = vi.spyOn(EdgeTTS.prototype, "streamAudio").mockImplementation(streamAudio);
    for (const [text, providerConfig, providerOverrides, expectedVoice, lang] of [
      ["Hello", {}, {}, voice, "pt-BR"],
      ["Hello", { lang: " " }, {}, voice, "pt-BR"],
      ["Hello", configured, {}, voice, "fr-CA"],
      ["Hello", explicit, { lang: "it-IT" }, voice, "de-DE"],
      ["你好", explicit, { voice: " " }, "zh-CN-XiaoxiaoNeural", "zh-CN"],
      ["你好", {}, { voice }, voice, "pt-BR"],
    ] as const) {
      stream.mockClear();
      await provider.synthesize({ ...request(text), providerConfig, providerOverrides });
      expect(stream).toHaveBeenCalledExactlyOnceWith(text);
      expect(stream.mock.contexts[0]).toMatchObject({ voice: expectedVoice, lang });
    }
  });

  it("uses the profile codec only for omitted playback and retains MP3 recovery", async () => {
    profileFixture.mockReturnValue({ outputFormat: "opus" });
    const opus = "ogg-24khz-16bit-mono-opus";
    const context = { cfg: {}, timeoutMs: 1_000 };
    const talk = (outputFormat?: string) =>
      provider.resolveTalkConfig?.({
        ...context,
        baseTtsConfig: {},
        talkProviderConfig: { outputFormat },
      });
    const omitted = talk(" ");
    const explicit = talk(" custom-format ");
    assert(omitted && explicit);
    expect(omitted.outputFormat).toBe(opus);
    expect(explicit.outputFormat).toBe("custom-format");
    const tts = vi.spyOn(EdgeTTS.prototype, "ttsPromise").mockImplementation(writeAudio);
    const play = (providerConfig: NonNullable<typeof omitted>, outputFormat?: string) =>
      provider.synthesize({ ...request(), providerConfig, providerOverrides: { outputFormat } });
    await expect(play(omitted)).resolves.toMatchObject({
      outputFormat: opus,
      fileExtension: ".ogg",
    });
    await expect(play(explicit)).resolves.toMatchObject({ outputFormat: "custom-format" });
    await expect(play(omitted, " override ")).resolves.toMatchObject({ outputFormat: "override" });
    tts.mockRejectedValueOnce(new Error("unsupported format"));
    await expect(play(omitted)).resolves.toMatchObject(expectedAudio);
    expect(tts.mock.contexts).toMatchObject([
      { outputFormat: opus },
      { outputFormat: "custom-format" },
      { outputFormat: "override" },
      { outputFormat: opus },
      { outputFormat: expectedAudio.outputFormat },
    ]);
  });

  it("uses the supported Microsoft synthesis endpoint and authentication parameter", async () => {
    const webSocketModule: typeof import("ws") = createRequire(import.meta.url)("ws");
    let requestUrl: URL | undefined;
    const intercepted = new Error("synthesis handshake intercepted");
    vi.spyOn(webSocketModule, "WebSocket").mockImplementation(function (address) {
      requestUrl = new URL(String(address));
      throw intercepted;
    });
    await expect(provider.synthesize(request("Hello"))).rejects.toBe(intercepted);
    expect(`${requestUrl?.origin}${requestUrl?.pathname}`).toBe(
      "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1",
    );
    expect(requestUrl?.searchParams.has("Ocp-Apim-Subscription-Key")).toBe(true);
  });

  it("rejects blank text before calling Edge TTS", async () => {
    const tts = vi.fn<typeof EdgeTTS.prototype.ttsPromise>();
    await expect(synthesize(tts, " \n\t ")).rejects.toThrow("Microsoft TTS text cannot be empty");
    expect(tts).not.toHaveBeenCalled();
  });

  it("throws after one retry when the output file stays empty", async () => {
    const tts = vi.fn(async (_text: string, filePath: string) => {
      writeFileSync(filePath, "");
    });
    await expect(synthesize(tts)).rejects.toThrow("Edge TTS produced empty audio file after retry");
    expect(tts.mock.calls.map(([text]) => text)).toEqual(["Hello", "Hello"]);
  });

  it("succeeds when the output file has content", async () => {
    const tts = vi.fn(writeAudio);
    await expect(synthesize(tts)).resolves.toMatchObject(expectedAudio);
    const firstCall = tts.mock.calls[0];
    assert(firstCall);
    const stagedPath = firstCall[1];
    expect(path.basename(stagedPath)).toMatch(/speech[.]mp3.*[.]part$/);
    expect([stagedPath, path.dirname(stagedPath)].filter(existsSync)).toEqual([]);
  });

  it("retries once when Edge TTS resolves without creating an output file", async () => {
    profileFixture.mockReturnValue({ language: "pt-BR" });
    const tts = vi.fn(writeAudio).mockResolvedValueOnce(undefined);
    await expect(synthesize(tts)).resolves.toMatchObject({ audioBuffer });
    expect(tts.mock.calls.map(([text]) => text)).toEqual(["Hello", "Hello"]);
    expect(tts.mock.contexts).toMatchObject([{ lang: "pt-BR" }, { lang: "pt-BR" }]);
  });

  it("does not retry provider errors", async () => {
    const tts = vi
      .fn<typeof EdgeTTS.prototype.ttsPromise>()
      .mockRejectedValue(new Error("upstream timeout"));
    await expect(synthesize(tts)).rejects.toThrow("upstream timeout");
    expect(tts.mock.calls).toEqual([["Hello", expect.any(String)]]);
  });

  it("falls back to the default format when the configured format fails", async () => {
    profileFixture.mockReturnValue({ language: "pt-BR" });
    const tts = vi
      .spyOn(EdgeTTS.prototype, "ttsPromise")
      .mockRejectedValueOnce(new Error("unsupported output format"))
      .mockImplementation(writeAudio);
    await expect(
      provider.synthesize(request("Hello", "ogg-24khz-16bit-mono-opus")),
    ).resolves.toMatchObject(expectedAudio);
    expect(tts.mock.contexts).toMatchObject([{ lang: "pt-BR" }, { lang: "pt-BR" }]);
    const stagedPaths = tts.mock.calls.map(([, filePath]) => filePath);
    expect(stagedPaths).toEqual([
      expect.stringMatching(/speech[.]ogg.*[.]part$/),
      expect.stringMatching(/speech[.]mp3.*[.]part$/),
    ]);
    expect(stagedPaths.filter(existsSync)).toEqual([]);
  });
});
