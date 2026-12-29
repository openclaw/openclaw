import { resolveConfiguredCapabilityProviderAsync } from "openclaw/plugin-sdk/provider-selection-runtime";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { readMaynaTranscript, transcribeMaynaAudio } from "./mayna-audio.js";
import {
  buildMaynaRealtimeTranscriptionProvider,
  buildMaynaRealtimeUrl,
  toMaynaEndpointing,
} from "./mayna-realtime-transcription-provider.js";
import {
  normalizeMaynaKeyterms,
  normalizeMaynaLanguage,
  normalizeMaynaLanguageList,
} from "./mayna-shared.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => {
  const original = await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>();
  return {
    ...original,
    createSubsystemLogger: (name: string) =>
      Object.assign(original.createSubsystemLogger(name), { warn }),
  };
});

const AUTH_ID = "MAXXXXXXXXXXXXXXXXXX";

describe("Mayna languages", () => {
  it("drops region tags and accepts multi", () => {
    expect(normalizeMaynaLanguage("en-IN")).toBe("en");
    expect(normalizeMaynaLanguage("HI")).toBe("hi");
    expect(normalizeMaynaLanguage("multi")).toBe("multi");
    expect(normalizeMaynaLanguage(undefined)).toBeUndefined();
  });

  it("rejects languages Mayna doesn't support", () => {
    expect(() => normalizeMaynaLanguage("fr")).toThrow(/Unsupported Mayna language/);
  });

  it("limits code-switching to four languages", () => {
    expect(normalizeMaynaLanguageList("hi,en")).toEqual(["hi", "en"]);
    expect(() => normalizeMaynaLanguageList(["hi", "en", "ta", "te", "bn"])).toThrow(/at most 4/);
  });

  it("splits key terms", () => {
    expect(normalizeMaynaKeyterms("Plivo, Koyal")).toEqual(["Plivo", "Koyal"]);
    expect(normalizeMaynaKeyterms("")).toBeUndefined();
  });
});

describe("Mayna realtime URL", () => {
  it("sends phone audio as 8 kHz mu-law with key terms", () => {
    const url = new URL(
      buildMaynaRealtimeUrl({
        authId: AUTH_ID,
        model: "mayna-v1",
        language: "en",
        keyterms: ["Plivo", "Koyal"],
        encoding: "mulaw",
        sampleRate: 8000,
        interimResults: true,
        endpointing: 192,
      }),
    );
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("api.plivo.com");
    expect(url.pathname).toBe(`/v1/Account/${AUTH_ID}/STT/Realtime/`);
    expect(url.searchParams.get("encoding")).toBe("mulaw");
    expect(url.searchParams.get("sample_rate")).toBe("8000");
    expect(url.searchParams.get("keyterm")).toBe("Plivo,Koyal");
    expect(url.searchParams.get("utterance_end_ms")).toBe("1000");
  });

  it("requires a language list for multi", () => {
    expect(() =>
      buildMaynaRealtimeUrl({
        authId: AUTH_ID,
        model: "mayna-v1",
        language: "multi",
        encoding: "mulaw",
        sampleRate: 8000,
        interimResults: false,
        endpointing: 192,
      }),
    ).toThrow(/needs a languages list/);
  });

  it("rounds endpointing to Mayna's steps", () => {
    expect(toMaynaEndpointing(undefined)).toBe(192);
    expect(toMaynaEndpointing(800)).toBe(192);
    expect(toMaynaEndpointing(100)).toBe(96);
    expect(toMaynaEndpointing(false)).toBe(false);
  });
});

describe("Mayna batch transcript", () => {
  it("joins channel transcripts", () => {
    expect(
      readMaynaTranscript({ channels: [{ transcript: " Hello " }, { transcript: "World" }] }),
    ).toBe("Hello\n\nWorld");
  });

  it("returns an empty string for channels without speech", () => {
    expect(readMaynaTranscript({ channels: [{ transcript: " " }, { transcript: "" }] })).toBe("");
    expect(readMaynaTranscript({ channels: [] })).toBeUndefined();
  });

  it("returns undefined when there is no channel list", () => {
    expect(readMaynaTranscript({ message: "transcription queued" })).toBeUndefined();
  });

  it("rejects malformed channels", () => {
    expect(() => readMaynaTranscript({ channels: [{ transcript: 3 }] })).toThrow(/malformed/);
  });
});

describe("Plivo credentials from one key", () => {
  it("accepts id:token, an ID with the env token, or a token with the env ID", async () => {
    const { requirePlivoCredentialsFromApiKey } = await import("./mayna-shared.js");
    const saved = { id: process.env.PLIVO_AUTH_ID, token: process.env.PLIVO_AUTH_TOKEN };
    try {
      process.env.PLIVO_AUTH_ID = AUTH_ID;
      process.env.PLIVO_AUTH_TOKEN = "env-token";
      expect(requirePlivoCredentialsFromApiKey(`${AUTH_ID}:key-token`)).toEqual({
        authId: AUTH_ID,
        authToken: "key-token",
      });
      expect(requirePlivoCredentialsFromApiKey(AUTH_ID)).toEqual({
        authId: AUTH_ID,
        authToken: "env-token",
      });
      expect(requirePlivoCredentialsFromApiKey("only-token")).toEqual({
        authId: AUTH_ID,
        authToken: "only-token",
      });
      delete process.env.PLIVO_AUTH_ID;
      expect(() => requirePlivoCredentialsFromApiKey("only-token")).toThrow(/missing/);
      expect(() => requirePlivoCredentialsFromApiKey("not-an-id:key-token")).toThrow(
        /auth ID is invalid/,
      );
    } finally {
      process.env.PLIVO_AUTH_ID = saved.id;
      process.env.PLIVO_AUTH_TOKEN = saved.token;
      if (saved.id === undefined) {
        delete process.env.PLIVO_AUTH_ID;
      }
      if (saved.token === undefined) {
        delete process.env.PLIVO_AUTH_TOKEN;
      }
    }
  });
});

describe("Mayna batch requests", () => {
  installPinnedHostnameTestHooks();
  const request = {
    buffer: Buffer.from("audio"),
    fileName: "memo.wav",
    mime: "audio/wav",
    apiKey: `${AUTH_ID}:key-token`,
    timeoutMs: 5_000,
  };
  const expectedAuth = `Basic ${Buffer.from(`${AUTH_ID}:key-token`).toString("base64")}`;

  it("ignores a base URL, headers and auth inherited from another provider", async () => {
    const fetchFn = vi.fn(async () => Response.json({ channels: [{ transcript: "Hello" }] }));
    const result = await transcribeMaynaAudio({
      ...request,
      baseUrl: "https://other-vendor.example/v1",
      headers: { authorization: "Token other-vendor", "x-other-vendor": "1" },
      request: { auth: { mode: "authorization-bearer", token: "other-vendor" } },
      fetchFn,
    });
    expect(result.text).toBe("Hello");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).origin).toBe("https://api.plivo.com");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(expectedAuth);
    expect(headers.get("x-other-vendor")).toBeNull();
  });

  it("does not follow a redirect to another host", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(null, { status: 307, headers: { location: "https://other.example/" } }),
    );
    await expect(transcribeMaynaAudio({ ...request, fetchFn })).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("returns empty text when the audio has no speech", async () => {
    const fetchFn = vi.fn(async () => Response.json({ channels: [{ transcript: "  " }] }));
    await expect(transcribeMaynaAudio({ ...request, fetchFn })).resolves.toMatchObject({
      text: "",
    });
  });
});

describe("Mayna realtime credentials", () => {
  afterEach(() => vi.unstubAllEnvs());

  type SessionOptions = { headers: () => Promise<Record<string, string>>; url: () => string };
  const createSession = vi.fn();
  const provider = buildMaynaRealtimeTranscriptionProvider({
    createRealtimeTranscriptionWebSocketSession: createSession,
  });

  it.each(["apiKey", "authToken"])(
    "keeps the configured account after the host resolves the config (%s)",
    async (field) => {
      vi.stubEnv("PLIVO_AUTH_ID", "MAYYYYYYYYYYYYYYYYYY");
      vi.stubEnv("PLIVO_AUTH_TOKEN", "env-token");
      createSession.mockReset();
      const providerConfig = provider.resolveConfig?.({
        cfg: {},
        rawConfig: { providers: { plivo: { authId: AUTH_ID, [field]: "config-token" } } },
      });
      assert(providerConfig, "expected a resolved config");
      provider.createSession({ cfg: {}, providerConfig });
      const options = createSession.mock.calls[0]?.[0] as SessionOptions;
      expect(new URL(options.url()).pathname).toContain(AUTH_ID);
      expect((await options.headers()).Authorization).toBe(
        `Basic ${Buffer.from(`${AUTH_ID}:config-token`).toString("base64")}`,
      );

      vi.stubEnv("PLIVO_AUTH_ID", undefined);
      vi.stubEnv("PLIVO_AUTH_TOKEN", undefined);
      expect(provider.isConfigured({ cfg: {}, providerConfig, selectedExplicitly: true })).toBe(
        true,
      );
    },
  );

  it("logs which credential is wrong when Voice Call checks an explicit choice", async () => {
    warn.mockReset();
    const providerConfig = { authId: "not/an-id", apiKey: "config-token" };
    const check = (selectedExplicitly: boolean) =>
      provider.isConfiguredAsync?.({ cfg: {}, providerConfig, selectedExplicitly });
    expect(await check(false)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(await check(true)).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/auth ID is invalid/));
  });

  it("takes live calls only when the user picks Mayna", async () => {
    vi.stubEnv("PLIVO_AUTH_ID", AUTH_ID);
    vi.stubEnv("PLIVO_AUTH_TOKEN", "env-token");
    const select = (configuredProviderId?: string) =>
      resolveConfiguredCapabilityProviderAsync({
        configuredProviderId,
        providerConfigs: {},
        cfg: {},
        cfgForResolve: {},
        getConfiguredProvider: () => provider,
        listProviders: () => [provider],
        resolveProviderConfig: ({ cfg, rawConfig }) =>
          provider.resolveConfig?.({ cfg, rawConfig }) ?? rawConfig,
        isProviderConfigured: ({ provider: candidate, ...ctx }) =>
          candidate.isConfiguredAsync?.(ctx) ?? false,
      });
    expect(await select()).toMatchObject({ ok: false, code: "provider-not-configured" });
    expect(await select("plivo")).toMatchObject({ ok: true });
  });
});

describe("Mayna realtime turns", () => {
  it("ignores the lone punctuation Mayna sends after a turn has ended", () => {
    const createSession = vi.fn();
    const onPartial = vi.fn();
    const onSpeechStart = vi.fn();
    const onTranscript = vi.fn();
    buildMaynaRealtimeTranscriptionProvider({
      createRealtimeTranscriptionWebSocketSession: createSession,
    }).createSession({ cfg: {}, providerConfig: {}, onPartial, onSpeechStart, onTranscript });
    const session = createSession.mock.calls[0]?.[0] as {
      onMessage: (event: unknown, transport: unknown) => void;
    };
    const results = (transcript: string, flags: object) =>
      session.onMessage(
        { type: "Results", channel: { alternatives: [{ transcript }] }, ...flags },
        {},
      );

    results("Yes, that's right", { is_final: true, speech_final: true });
    results(".", { is_final: true });
    session.onMessage({ type: "UtteranceEnd", last_word_end: 1.8 }, {});

    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("Yes, that's right");
    expect(onSpeechStart).toHaveBeenCalledOnce();
    expect(onPartial).not.toHaveBeenCalled();
  });
});

describe("Plivo STT manifest", () => {
  it("offers only the token as an API key", () => {
    expect(manifest.setup.providers[0]?.envVars).toEqual(["PLIVO_AUTH_TOKEN"]);
  });

  it("opts out of automatic file transcription", () => {
    const registerMediaUnderstandingProvider = vi.fn();
    plugin.register({
      registerMediaUnderstandingProvider,
      registerRealtimeTranscriptionProvider: vi.fn(),
    } as never);
    expect(registerMediaUnderstandingProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "plivo", autoSelect: { audio: false } }),
    );
  });

  it("does not rank Mayna for automatic audio transcription", () => {
    expect(manifest.mediaUnderstandingProviderMetadata.plivo).not.toHaveProperty("autoPriority");
  });
});
