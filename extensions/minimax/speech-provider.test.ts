import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import {
  isProviderAuthProfileConfigured,
  isProviderAuthProfileConfiguredAsync,
} from "openclaw/plugin-sdk/provider-auth";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawStateDatabaseAsync,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechDirectivePolicy } from "../test-support/speech-directive-policy.test-support.js";

const transcode = vi.hoisted(() => vi.fn());

// mock-isolation: Capture speech transcoding without invoking ffmpeg.
vi.mock("openclaw/plugin-sdk/media-runtime", () => ({
  transcodeAudioBufferToOpus: transcode,
}));

import { buildMinimaxSpeechProvider } from "./speech-provider-factory.js";

function seedMinimaxPortalProfile(agentDir: string) {
  const credential = { type: "token" as const, provider: "minimax-portal", token: "portal-token" };
  saveAuthProfileStore({ version: 1, profiles: { "minimax-portal:test": credential } }, agentDir, {
    filterExternalAuthProfiles: false,
    syncExternalCli: false,
  });
}

const provider = buildMinimaxSpeechProvider({
  isProviderAuthProfileConfigured,
  isProviderAuthProfileConfiguredAsync,
});

const { resolveConfig, parseDirectiveToken } = provider;
if (!resolveConfig || !parseDirectiveToken) {
  throw new Error("MiniMax speech provider must expose config and directive hooks");
}
const resolveProviderConfig = (rawConfig: Record<string, unknown>) =>
  resolveConfig({ rawConfig, cfg: {}, timeoutMs: 30000 });

describe("resolveConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["the portal host", {}, {}, "https://api.minimaxi.com"],
    ["a TTS host", { baseUrl: "https://tts.example" }, {}, "https://tts.example"],
    ["a Talk host", {}, { baseUrl: "https://talk.example" }, "https://talk.example"],
  ])("uses %s for Talk", (_name, minimax, talkProviderConfig, baseUrl) => {
    vi.stubEnv("MINIMAX_API_HOST", "");
    const portal = { baseUrl: "https://api.minimaxi.com/anthropic", models: [] };
    expect(
      provider.resolveTalkConfig?.({
        cfg: { models: { providers: { "minimax-portal": portal } } },
        baseTtsConfig: { providers: { minimax } },
        talkProviderConfig,
        timeoutMs: 30_000,
      }),
    ).toMatchObject({ baseUrl });
  });

  it("leaves the Talk model unset for shared voice model selection", () => {
    vi.stubEnv("MINIMAX_TTS_MODEL", undefined);
    const config = provider.resolveTalkConfig?.({
      cfg: {},
      baseTtsConfig: {},
      talkProviderConfig: {},
      timeoutMs: 30_000,
    });
    expect(config?.model).toBeUndefined();
  });

  it("reads from providers.minimax in rawConfig", () => {
    const minimax = {
      baseUrl: "https://custom.api.com",
      model: "speech-01-turbo",
      voiceId: "Chinese (Mandarin)_Warm_Girl",
      speed: 1.5,
      vol: 2,
      pitch: 3,
    };
    expect(resolveProviderConfig({ providers: { minimax } })).toMatchObject(minimax);
  });

  it.each([
    ["https://api.minimax.io/anthropic", "https://api.minimax.io"],
    ["https://api.minimaxi.com/anthropic", "https://api.minimaxi.com"],
  ])("keeps the Models API host %s for saved speech keys", async (apiHost, baseUrl) => {
    vi.stubEnv("MINIMAX_API_HOST", apiHost);
    vi.stubEnv("MINIMAX_TTS_MODEL", "speech-01-turbo");
    vi.stubEnv("MINIMAX_TTS_VOICE_ID", "Chinese (Mandarin)_Gentle_Boy");
    const providerConfig = resolveProviderConfig({});
    expect(providerConfig).toMatchObject({
      baseUrl,
      model: "speech-01-turbo",
      voiceId: "Chinese (Mandarin)_Gentle_Boy",
    });
    const context = { cfg: {}, providerConfig, timeoutMs: 30000 };
    expect(await provider.canUseSavedModelApiKey?.(context, "synthesis")).toBe(true);
    expect(
      await provider.canUseSavedModelApiKey?.(
        {
          ...context,
          providerConfig: { ...providerConfig, baseUrl: "https://speech.example.test" },
        },
        "synthesis",
      ),
    ).toBe(false);
  });
});

describe("parseDirectiveToken", () => {
  const policy = createSpeechDirectivePolicy();

  it.each([
    [
      "voice",
      "Chinese (Mandarin)_Warm_Girl",
      {},
      { handled: true, overrides: { voiceId: "Chinese (Mandarin)_Warm_Girl" } },
    ],
    ["model", "speech-01-turbo", {}, { handled: true, overrides: { model: "speech-01-turbo" } }],
    ["speed", "1.5", {}, { handled: true, overrides: { speed: 1.5 } }],
    ["vol", "10", {}, { handled: true, overrides: { vol: 10 } }],
    ["pitch", "-3", {}, { handled: true, overrides: { pitch: -3 } }],
    ["speed", "5.0", {}, { handled: true, warnings: [expect.any(String)] }],
    ["unknown_key", "whatever", {}, { handled: false }],
    ["voice", "test", { allowVoice: false }, { handled: true }],
    ["model", "test", { allowModelId: false }, { handled: true }],
  ] as const)("parses %s=%s under policy %j", (key, value, flags, expected) => {
    expect(parseDirectiveToken({ key, value, policy: { ...policy, ...flags } })).toEqual(expected);
  });
});

describe("MiniMax auth and synthesis", () => {
  let stateDir: string;
  let agentDir: string;
  const fetchMock = vi.fn<typeof fetch>();
  function synthesize(overrides: Partial<Parameters<typeof provider.synthesize>[0]> = {}) {
    return provider.synthesize({
      text: "Test",
      cfg: {},
      providerConfig: { apiKey: "sk-test" },
      target: "audio-file",
      timeoutMs: 30000,
      ...overrides,
    });
  }

  function mockAudioResponse(audio = "audio") {
    fetchMock.mockResolvedValueOnce(
      Response.json({ data: { audio: Buffer.from(audio).toString("hex") } }),
    );
  }
  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(tmpdir(), "openclaw-minimax-tts-"));
    agentDir = path.join(stateDir, "agents", "main", "agent");
    await mkdir(agentDir, { recursive: true });
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_AGENT_DIR", agentDir);
    vi.stubEnv("MINIMAX_API_KEY", undefined);
    vi.stubEnv("MINIMAX_OAUTH_TOKEN", undefined);
    vi.stubEnv("MINIMAX_CODE_PLAN_KEY", undefined);
    vi.stubEnv("MINIMAX_CODING_API_KEY", undefined);
    clearRuntimeAuthProfileStoreSnapshots();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    transcode.mockReset();
  });

  afterEach(async () => {
    try {
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      clearRuntimeAuthProfileStoreSnapshots();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
    await rm(stateDir, { recursive: true, force: true });
  });

  it.each([false, true])(
    "reports configured=%s for portal profile availability",
    async (available) => {
      if (available) {
        seedMinimaxPortalProfile(agentDir);
      }
      await expect(
        provider.isConfiguredAsync?.({ providerConfig: {}, timeoutMs: 30000 }),
      ).resolves.toBe(available);
    },
  );

  const firstFetchInit = () => fetchMock.mock.calls[0]?.[1];

  function firstFetchBody(): unknown {
    const body = firstFetchInit()?.body;
    if (typeof body !== "string") {
      throw new Error("Expected MiniMax TTS fetch init body");
    }
    return JSON.parse(body);
  }

  it("resolves the default voice but supplies the default speed only on the wire", async () => {
    vi.stubEnv("MINIMAX_TTS_VOICE_ID", undefined);
    vi.stubEnv("MINIMAX_TTS_MODEL", undefined);
    const providerConfig = resolveProviderConfig({ providers: { minimax: { apiKey: "sk-test" } } });
    expect(providerConfig.voiceId).toBe("English_expressive_narrator");
    expect(providerConfig.speed).toBeUndefined();
    mockAudioResponse();
    const result = await synthesize({ providerConfig });
    expect(firstFetchBody()).toEqual({
      model: "speech-2.8-hd",
      text: "Test",
      stream: false,
      output_format: "hex",
      voice_setting: { voice_id: "English_expressive_narrator", speed: 1, vol: 1, pitch: 0 },
      audio_setting: { format: "mp3", sample_rate: 32000 },
    });
    expect(result).toEqual({
      audioBuffer: Buffer.from("audio"),
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: false,
    });
  });

  it.each([
    [" ", { voiceId: " ", speed: "1.5" }, {}, "English_expressive_narrator", 1],
    [" env ", { voiceId: " ", speed: 0.49 }, {}, "env", 1],
    ["env", { voiceId: " config ", speed: 0.5 }, { voiceId: " ", speed: 2.01 }, "config", 0.5],
    ["env", { voiceId: "config", speed: 1.25 }, { voiceId: " override ", speed: 2 }, "override", 2],
  ] as const)(
    "applies voice and speed precedence with env %j, config %j and overrides %j",
    async (env, config, providerOverrides, voiceId, speed) => {
      vi.stubEnv("MINIMAX_TTS_VOICE_ID", env);
      mockAudioResponse();
      await synthesize({ providerConfig: { apiKey: "sk-test", ...config }, providerOverrides });
      expect(firstFetchBody()).toMatchObject({ voice_setting: { voice_id: voiceId, speed } });
    },
  );

  it("transcodes MiniMax MP3 to Opus for voice-note targets", async () => {
    mockAudioResponse("fake-mp3-data");
    transcode.mockResolvedValueOnce(Buffer.from("fake-opus-data"));

    const result = await synthesize({
      text: "Hello world",
      providerConfig: { apiKey: "sk-test", baseUrl: "https://api.minimaxi.com" },
      target: "voice-note",
    });

    expect(result).toMatchObject({
      outputFormat: "opus",
      fileExtension: ".opus",
      voiceCompatible: true,
      audioBuffer: Buffer.from("fake-opus-data"),
    });
    expect(transcode).toHaveBeenCalledWith({
      audioBuffer: Buffer.from("fake-mp3-data"),
      inputExtension: "mp3",
      tempPrefix: "tts-minimax-",
      timeoutMs: 30000,
    });
  });

  it.each([
    [
      "providerOverrides",
      {
        model: "speech-01-turbo",
        voiceId: "custom_voice",
        speed: 1.5,
        vol: 1.5,
        pitch: 0.5,
      },
      {
        model: "speech-01-turbo",
        voice_setting: { voice_id: "custom_voice", speed: 1.5, vol: 1.5, pitch: 0 },
      },
    ],
    [
      "providerConfig",
      { apiKey: "sk-test", speed: 3, vol: -1, pitch: 20 },
      { model: "speech-2.8-hd", voice_setting: { speed: 1, vol: 1, pitch: 0 } },
    ],
  ] as const)("normalizes %s synthesis settings", async (field, settings, expected) => {
    vi.stubEnv("MINIMAX_TTS_MODEL", undefined);
    mockAudioResponse();
    await synthesize(
      field === "providerOverrides"
        ? { providerOverrides: settings }
        : { providerConfig: settings },
    );
    expect(firstFetchBody()).toMatchObject(expected);
  });

  it.each([
    ["configured key", "  sk-config  ", true, "sk-cp-env", "Bearer sk-config", 0],
    ["blank configured key", " \t ", true, "sk-cp-env", "Bearer portal-token", 1],
    ["portal profile", undefined, true, "sk-cp-env", "Bearer portal-token", 1],
    ["token-plan environment", undefined, false, "sk-cp-env", "Bearer sk-cp-env", 1],
    ["API-key environment", undefined, false, undefined, "Bearer sk-env", 1],
  ] as const)(
    "selects %s with only required profile resolution",
    async (_name, apiKey, portal, tokenPlanKey, authorization, profileLookups) => {
      const profileLookup = vi.spyOn(
        await import("openclaw/plugin-sdk/provider-auth"),
        "resolveProviderAuthProfileApiKey",
      );
      vi.stubEnv("MINIMAX_API_KEY", "sk-env");
      vi.stubEnv("MINIMAX_CODING_API_KEY", tokenPlanKey);
      if (portal) {
        seedMinimaxPortalProfile(agentDir);
      }
      mockAudioResponse();
      const result = await synthesize({
        cfg: portal
          ? {
              models: {
                providers: {
                  "minimax-portal": { baseUrl: "https://api.minimaxi.com/anthropic", models: [] },
                },
              },
            }
          : {},
        providerConfig: { apiKey },
      });

      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        portal ? "https://api.minimaxi.com/v1/t2a_v2" : "https://api.minimax.io/v1/t2a_v2",
      );
      expect(firstFetchInit()?.headers).toEqual({
        Authorization: authorization,
        "Content-Type": "application/json",
      });
      expect(result.audioBuffer).toEqual(Buffer.from("audio"));
      expect(profileLookup).toHaveBeenCalledTimes(profileLookups);
    },
  );

  it("does not send a request for a blank environment API key", async () => {
    process.env.MINIMAX_API_KEY = "   ";

    await expect(synthesize({ providerConfig: {} })).rejects.toThrow("MiniMax TTS auth missing");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("uses changed profile defaults for Talk without changing the listed voices", async () => {
    vi.stubEnv("MINIMAX_TTS_VOICE_ID", undefined);
    vi.resetModules();
    vi.doMock("./model-profiles/speech.generated.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./model-profiles/speech.generated.js")>()),
      MINIMAX_SPEECH_DEFAULTS: {
        voice: "Chinese (Mandarin)_Lively_Girl",
        speed: 1.25,
        outputFormat: "wav",
      },
    }));
    try {
      const factory = await import("./speech-provider-factory.js");
      const changed = factory.buildMinimaxSpeechProvider({
        isProviderAuthProfileConfigured,
        isProviderAuthProfileConfiguredAsync,
      });
      const voices = await changed.listVoices?.({});
      expect(voices?.[0]?.id).toBe("English_expressive_narrator");
      expect(voices).toEqual(await provider.listVoices?.({}));
      const providerConfig = changed.resolveTalkConfig?.({
        cfg: {},
        baseTtsConfig: { providers: { minimax: { apiKey: "sk-test" } } },
        talkProviderConfig: {},
        timeoutMs: 30000,
      });
      if (!providerConfig) {
        throw new Error("Missing MiniMax Talk config");
      }
      expect(providerConfig.voiceId).toBe("Chinese (Mandarin)_Lively_Girl");
      expect(providerConfig.speed).toBeUndefined();
      mockAudioResponse();
      const file = await changed.synthesize({
        text: "Test",
        cfg: {},
        providerConfig,
        target: "audio-file",
        timeoutMs: 30000,
      });
      expect(firstFetchBody()).toMatchObject({
        voice_setting: { voice_id: "Chinese (Mandarin)_Lively_Girl", speed: 1.25 },
        audio_setting: { format: "wav", sample_rate: 32000 },
        output_format: "hex",
      });
      expect(file).toMatchObject({
        outputFormat: "wav",
        fileExtension: ".wav",
        voiceCompatible: false,
      });

      fetchMock.mockClear();
      mockAudioResponse("wav-input");
      transcode.mockResolvedValueOnce(Buffer.from("opus-output"));
      const note = await changed.synthesize({
        text: "Note",
        cfg: {},
        providerConfig,
        providerOverrides: { voiceId: "custom", speed: 1.5 },
        target: "voice-note",
        timeoutMs: 30000,
      });
      expect(firstFetchBody()).toMatchObject({
        voice_setting: { voice_id: "custom", speed: 1.5 },
        audio_setting: { format: "wav", sample_rate: 32000 },
      });
      expect(transcode).toHaveBeenCalledWith(
        expect.objectContaining({ audioBuffer: Buffer.from("wav-input"), inputExtension: "wav" }),
      );
      expect(note).toEqual({
        audioBuffer: Buffer.from("opus-output"),
        outputFormat: "opus",
        fileExtension: ".opus",
        voiceCompatible: true,
      });
    } finally {
      vi.doUnmock("./model-profiles/speech.generated.js");
      vi.resetModules();
    }
  });
});
