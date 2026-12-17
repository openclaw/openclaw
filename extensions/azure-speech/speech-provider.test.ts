import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterAll, afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";

type MaxBytes =
  typeof import("openclaw/plugin-sdk/media-generation-runtime").resolveGeneratedMediaMaxBytes;
const { maxBytesMock, profileFixture } = vi.hoisted(() => ({
  maxBytesMock: vi.fn<MaxBytes>(),
  profileFixture:
    vi.fn<() => { voice?: string; language?: string; outputFormat?: "mp3" | "wav" } | undefined>(),
}));

vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    get AZURE_SPEECH_DEFAULTS() {
      return { ...actual.AZURE_SPEECH_DEFAULTS, ...profileFixture() };
    },
  };
});

// mock-isolation: The SDK facade imports host workers that trigger unrelated test-worker compilation.
vi.mock("openclaw/plugin-sdk/media-generation-runtime", () => ({
  resolveGeneratedMediaMaxBytes: maxBytesMock,
}));

import plugin from "./index.js";
import { buildAzureSpeechProvider } from "./speech-provider.js";

type Config = Record<string, unknown>;

describe("buildAzureSpeechProvider", () => {
  installPinnedHostnameTestHooks();
  const fetchMock = vi.fn<typeof fetch>();
  const provider = buildAzureSpeechProvider();
  const synthesisRequest = {
    text: "hello",
    cfg: {},
    providerConfig: { apiKey: "key", region: "eastus", voice: "en-US-JennyNeural" },
    timeoutMs: 30_000,
  };
  const context = { cfg: {}, timeoutMs: 30_000 };
  const synthesize = (providerConfig: Config) =>
    provider.synthesize({ ...synthesisRequest, providerConfig, target: "audio-file" });
  const resolveConfig = (providers: Config) =>
    provider.resolveConfig!({ ...context, rawConfig: { providers } });
  const resolveTalk = (base: Config, talkProviderConfig: Config) =>
    provider.resolveTalkConfig!({
      ...context,
      baseTtsConfig: { providers: { "azure-speech": base } },
      talkProviderConfig,
    });
  const isConfigured = (providerConfig: Config) =>
    provider.isConfiguredAsync!({ ...context, providerConfig });
  const regionUrl = "https://eastus.tts.speech.microsoft.com";
  const customUrl = "https://speech.example.com/custom";
  const talkUrl = "https://talk.example.com/speech";
  const customBase = { baseUrl: customUrl };
  const talkEndpoint = { endpoint: `${talkUrl}/cognitiveservices/v1/` };
  const westusUrl = "https://westus.tts.speech.microsoft.com";
  const voiceOverrides = { voice: "en-US-AriaNeural", lang: "en-US" };
  const expectFetch = (url: string, init: RequestInit) =>
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining(init));
  function expectAudio(
    result: unknown,
    lang: string,
    outputFormat: string,
    metadata: Config,
    voice = "en-US-AriaNeural",
  ) {
    expectFetch(`${regionUrl}/cognitiveservices/v1`, {
      method: "POST",
      headers: expect.objectContaining({
        "Ocp-Apim-Subscription-Key": "key",
        "X-Microsoft-OutputFormat": outputFormat,
      }),
      body: `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}">hello</voice></speak>`,
    });
    expect(result).toEqual({ audioBuffer: Buffer.from("audio-bytes"), outputFormat, ...metadata });
  }
  beforeEach(() => {
    profileFixture.mockReset();
    fetchMock
      .mockReset()
      .mockImplementation(
        async () =>
          new Response(Buffer.from("audio-bytes"), { headers: { "Content-Type": "audio/mpeg" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    maxBytesMock.mockReset().mockReturnValue(16 * 1024 * 1024);
    for (const key of [
      "AZURE_SPEECH_KEY",
      "AZURE_SPEECH_API_KEY",
      "AZURE_SPEECH_REGION",
      "AZURE_SPEECH_ENDPOINT",
      "SPEECH_KEY",
      "SPEECH_REGION",
    ]) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.doUnmock("./model-profiles/speech.generated.js");
    vi.doUnmock("openclaw/plugin-sdk/media-generation-runtime");
    vi.resetModules();
  });

  it("reports configured only when key plus region or endpoint is available", async () => {
    expect(await isConfigured({})).toBe(false);
    expect(await isConfigured({ apiKey: "key" })).toBe(false);
    expect(await isConfigured({ apiKey: "key", region: "eastus" })).toBe(true);
    vi.stubEnv("AZURE_SPEECH_KEY", "env-key");
    vi.stubEnv("AZURE_SPEECH_REGION", "eastus");
    expect(await isConfigured({})).toBe(true);
  });

  it("normalizes alias config and provider defaults", () => {
    const endpoint = `${westusUrl}/cognitiveservices/v1/`;
    expect(resolveConfig({ azure: { apiKey: "alias-key", endpoint } })).toEqual({
      lang: "en-US",
      outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      voiceNoteOutputFormat: "ogg-24khz-16bit-mono-opus",
      timeoutMs: undefined,
      apiKey: "alias-key",
      region: undefined,
      endpoint,
      baseUrl: westusUrl,
      voice: "en-US-JennyNeural",
    });
  });

  it("preserves inherited Talk settings when overrides are blank", () => {
    const params = { voiceId: " ", languageCode: " fr-FR ", outputFormat: " " };
    const talk = resolveTalk(
      { apiKey: "base-key", voice: "base-voice" },
      { ...params, apiKey: " " },
    );
    expect(talk).toMatchObject({ apiKey: "base-key", voice: "base-voice", lang: "fr-FR" });
    expect(provider.resolveTalkOverrides?.({ talkProviderConfig: {}, params })).toStrictEqual({
      lang: "fr-FR",
    });
  });

  it.each([
    ["endpoint without region", { region: undefined, endpoint: customUrl }, {}, customUrl],
    ["inherited region", {}, {}, regionUrl],
    ["inherited endpoint", { endpoint: `${customUrl}/cognitiveservices/v1` }, {}, customUrl],
    ["base URL + voice", { baseUrl: `${customUrl}/` }, { voiceId: "v" }, customUrl],
    ["explicit Talk endpoint", customBase, talkEndpoint, talkUrl],
    ["explicit Talk base URL", customBase, { baseUrl: `${talkUrl}/` }, talkUrl],
    ["explicit Talk region", customBase, { region: "westus" }, westusUrl],
  ] as const)("routes synthesis with %s", async (_name, base, talk, expected) => {
    const resolved = resolveTalk({ apiKey: "key", region: "eastus", ...base }, talk);
    await synthesize(resolveConfig({ "azure-speech": resolved }));
    expectFetch(`${expected}/cognitiveservices/v1`, { method: "POST" });
  });

  it.each([
    [{ region: "westus" }, "AZURE_SPEECH_REGION", "eastus", westusUrl],
    [{ endpoint: customUrl }, "AZURE_SPEECH_REGION", "eastus", customUrl],
    [{ region: "westus" }, "AZURE_SPEECH_ENDPOINT", customUrl, westusUrl],
  ] as const)("prefers config %j over %s", async (config, env, value, expected) => {
    vi.stubEnv(env, value);
    const providerConfig = { apiKey: "key", ...config };
    await synthesize(providerConfig);
    fetchMock.mockResolvedValueOnce(Response.json([]));
    await provider.listVoices?.({ providerConfig, timeoutMs: 30_000 });

    const urls = fetchMock.mock.calls.map(([url]) =>
      url instanceof Request ? url.url : url.toString(),
    );
    expect(urls).toEqual([
      `${expected}/cognitiveservices/v1`,
      `${expected}/cognitiveservices/voices/list`,
    ]);
  });

  it("parses provider-specific TTS directives", () => {
    const policy = createSpeechDirectivePolicy();
    const parse = (key: string, value: string) =>
      provider.parseDirectiveToken?.({ key, value, policy });
    expect(parse("azure_voice", "v")).toEqual({ handled: true, overrides: { voice: "v" } });
    expect(parse("azure_lang", "en-US")).toEqual({ handled: true, overrides: { lang: "en-US" } });
    expect(parse("azure_output_format", "ogg")).toEqual({
      handled: true,
      overrides: { outputFormat: "ogg" },
    });
  });

  it.each([
    [
      "audio-file",
      "audio-24khz-48kbitrate-mono-mp3",
      { fileExtension: ".mp3", voiceCompatible: false },
    ],
    ["voice-note", "ogg-24khz-16bit-mono-opus", { fileExtension: ".ogg", voiceCompatible: true }],
    ["telephony", "raw-8khz-8bit-mono-mulaw", { sampleRate: 8_000 }],
  ] as const)(
    "sends Jenny in the %s SSML when voice is omitted",
    async (target, format, metadata) => {
      const request = {
        ...synthesisRequest,
        providerConfig: { apiKey: "key", region: "eastus" },
      };
      const synthesizeTarget = () =>
        target === "telephony"
          ? provider.synthesizeTelephony?.(request)
          : provider.synthesize({ ...request, target });
      const result = await synthesizeTarget();
      expectAudio(result, "en-US", format, metadata, "en-US-JennyNeural");
      profileFixture.mockReturnValue({ language: "de-AT" });
      expectAudio(await synthesizeTarget(), "de-AT", format, metadata, "en-US-JennyNeural");
    },
  );

  it("uses the generated voice for the Azure alias and Talk unless overridden", async () => {
    profileFixture.mockReturnValue({ voice: "fixture-voice" });
    const { speechProviders } = await registerProviderPlugin({
      plugin,
      id: "azure-speech",
      name: "Azure Speech",
    });
    const registered = requireRegisteredProvider(speechProviders, "azure-speech");
    expect(registered.aliases).toEqual(["azure"]);
    const baseTtsConfig = {
      providers: { azure: { apiKey: "key", region: "eastus", voice: " ", voiceId: "ignored" } },
    };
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
    for (const [providerConfig, providerOverrides, expectedVoice] of [
      [talk, { voice: " " }, "fixture-voice"],
      [{ ...talk, voice: undefined, voiceId: " configured " }, {}, "configured"],
      [{ ...talk, voice: "configured" }, { voiceId: " request " }, "request"],
    ] as const) {
      const result = await registered.synthesize({
        ...synthesisRequest,
        providerConfig,
        providerOverrides,
        target: "audio-file",
      });
      expectAudio(
        result,
        "en-US",
        "audio-24khz-48kbitrate-mono-mp3",
        { fileExtension: ".mp3", voiceCompatible: false },
        expectedVoice,
      );
    }
  });

  it("applies the generated codec only to ordinary playback without a native format", async () => {
    profileFixture.mockReturnValue({ outputFormat: "wav" });
    const { speechProviders } = await registerProviderPlugin({
      plugin,
      id: "azure-speech",
      name: "Azure Speech",
    });
    const registered = requireRegisteredProvider(speechProviders, "azure-speech");
    const wav = "riff-24khz-16bit-mono-pcm";
    const mp3 = "audio-24khz-48kbitrate-mono-mp3";
    const opus = "ogg-24khz-16bit-mono-opus";
    const base = synthesisRequest.providerConfig;
    const talk = resolveTalk(base, { outputFormat: " " });
    expect(resolveConfig({ azure: base }).outputFormat).toBe(wav);
    expect(talk.outputFormat).toBe(wav);
    for (const [target, providerConfig, providerOverrides, format, fileExtension] of [
      ["audio-file", base, {}, wav, ".wav"],
      ["audio-file", talk, { outputFormat: " " }, wav, ".wav"],
      ["audio-file", { ...base, outputFormat: mp3 }, {}, mp3, ".mp3"],
      [
        "audio-file",
        resolveTalk(base, { outputFormat: mp3 }),
        { outputFormat: opus },
        opus,
        ".ogg",
      ],
      ["voice-note", base, {}, opus, ".ogg"],
    ] as const) {
      fetchMock.mockClear();
      const result = await registered.synthesize({
        ...synthesisRequest,
        target,
        providerConfig,
        providerOverrides,
      });
      expectAudio(
        result,
        "en-US",
        format,
        { fileExtension, voiceCompatible: format === opus },
        base.voice,
      );
    }
    fetchMock.mockClear();
    const phone = await registered.synthesizeTelephony?.({
      ...synthesisRequest,
      providerOverrides: { outputFormat: mp3 },
    });
    expectAudio(phone, "en-US", "raw-8khz-8bit-mono-mulaw", { sampleRate: 8_000 }, base.voice);
  });

  it("resolves the generated language through the Azure alias", () => {
    profileFixture.mockReturnValue({ language: "de-AT" });
    expect(resolveConfig({ azure: synthesisRequest.providerConfig })).toMatchObject({
      apiKey: "key",
      lang: "de-AT",
    });
  });

  it.each([
    ["omission", {}, undefined, {}, "de-AT"],
    ["empty lang", { lang: "", languageCode: "en-GB" }, { languageCode: " " }, {}, "de-AT"],
    ["configured lang", { lang: " en-US ", languageCode: "en-GB" }, {}, {}, "en-US"],
    ["blank request", { languageCode: "nl-NL" }, {}, { lang: " ", languageCode: "en-GB" }, "nl-NL"],
    ["Talk", { lang: "nl-NL" }, { languageCode: " fr-FR " }, {}, "fr-FR"],
    ["request alias", {}, { languageCode: "fr-FR" }, { languageCode: " it-IT " }, "it-IT"],
    ["request lang", {}, undefined, { lang: " es-US ", languageCode: "en-GB" }, "es-US"],
  ] as const)(
    "uses the generated SSML language unless overridden (%s)",
    async (_name, config, talk, providerOverrides, expectedLang) => {
      profileFixture.mockReturnValue({ language: "de-AT" });
      const base = { ...synthesisRequest.providerConfig, ...config };
      const result = await provider.synthesize({
        ...synthesisRequest,
        providerConfig: talk ? resolveTalk(base, talk) : base,
        providerOverrides,
        target: "audio-file",
      });
      expectAudio(
        result,
        expectedLang,
        "audio-24khz-48kbitrate-mono-mp3",
        { fileExtension: ".mp3", voiceCompatible: false },
        "en-US-JennyNeural",
      );
    },
  );

  it("uses native Ogg/Opus for voice-note output", async () => {
    const result = await provider.synthesize({
      ...synthesisRequest,
      providerOverrides: voiceOverrides,
      target: "voice-note",
    });
    expectAudio(result, "en-US", "ogg-24khz-16bit-mono-opus", {
      fileExtension: ".ogg",
      voiceCompatible: true,
    });
  });

  it("honors voice and language overrides for telephony output", async () => {
    const result = await provider.synthesizeTelephony?.({
      ...synthesisRequest,
      providerConfig: { ...synthesisRequest.providerConfig, lang: "en-US" },
      providerOverrides: { ...voiceOverrides, lang: "es-US" },
    });
    expectAudio(result, "es-US", "raw-8khz-8bit-mono-mulaw", { sampleRate: 8_000 });
  });

  it("uses configured voice-discovery credentials and timeout", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json([{ ShortName: "en-US-JennyNeural", DisplayName: "Jenny" }]),
    );
    const guardedFetch = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard");
    const voices = await provider.listVoices?.({
      providerConfig: { apiKey: "key", region: "eastus", timeoutMs: 45_000 },
      timeoutMs: 30_000,
    });
    expect(voices).toEqual([{ id: "en-US-JennyNeural", name: "Jenny" }]);
    expectFetch(`${regionUrl}/cognitiveservices/voices/list`, {
      headers: { "Ocp-Apim-Subscription-Key": "key" },
    });
    expect(guardedFetch).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 45_000 }));
  });

  it("rejects blank credentials across readiness, discovery, and synthesis", async () => {
    vi.stubEnv("AZURE_SPEECH_KEY", "   ");
    vi.stubEnv("AZURE_SPEECH_API_KEY", "   ");
    vi.stubEnv("SPEECH_KEY", "   ");
    const providerConfig = { apiKey: "   ", region: "eastus" };
    const missingKey = "Azure Speech API key missing";

    expect(await provider.isConfiguredAsync?.({ providerConfig, timeoutMs: 1_000 })).toBe(false);
    await expect(
      provider.listVoices?.({ apiKey: "   ", providerConfig, timeoutMs: 1_000 }),
    ).rejects.toThrow(missingKey);

    const request = { ...synthesisRequest, providerConfig, target: "audio-file" as const };
    await expect(provider.synthesize(request)).rejects.toThrow(missingKey);
    await expect(provider.synthesizeTelephony?.(request)).rejects.toThrow(missingKey);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
