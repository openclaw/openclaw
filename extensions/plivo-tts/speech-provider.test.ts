import "openclaw/plugin-sdk/compiled-subprocess-testing";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import {
  buildPlivoSpeechProvider,
  DEFAULT_PLIVO_VOICE_ID,
  finalizeStreamedWav,
} from "./speech-provider.js";

const AUTH_ID = "MAXXXXXXXXXXXXXXXXXX";
const AUTH_TOKEN = "test-token";

describe("plivo speech provider", () => {
  installPinnedHostnameTestHooks();

  const provider = buildPlivoSpeechProvider();
  const synthesizeTelephony = provider.synthesizeTelephony;
  assert(synthesizeTelephony, "Expected Plivo provider synthesizeTelephony");
  const request: SpeechSynthesisRequest = {
    text: "OpenClaw test",
    cfg: {},
    providerConfig: { authId: AUTH_ID, apiKey: AUTH_TOKEN },
    target: "audio-file",
    timeoutMs: 30_000,
  };
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock
      .mockReset()
      .mockResolvedValue(new Response(Buffer.from("audio-data"), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const lastCall = () => {
    const call = fetchMock.mock.calls[0] as [string, RequestInit] | undefined;
    assert(call, "expected Plivo fetch call");
    return { url: call[0], init: call[1], body: JSON.parse(call[1].body as string) };
  };

  it("posts to the account TTS endpoint with basic auth", async () => {
    await provider.synthesize(request);
    const { url, init, body } = lastCall();
    expect(url).toBe(`https://api.plivo.com/v1/Account/${AUTH_ID}/TTS/`);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Basic ${Buffer.from(`${AUTH_ID}:${AUTH_TOKEN}`).toString("base64")}`,
    );
    expect(body).toEqual({
      model_id: "koyal-v1",
      voice_id: DEFAULT_PLIVO_VOICE_ID,
      text: "OpenClaw test",
      output_format: { container: "wav", encoding: "pcm_s16le", sample_rate: 24_000 },
    });
  });

  it("offers only the token as an API key, so the auth id is never sent as one", () => {
    expect(manifest.setup.providers[0]?.envVars).toEqual(["PLIVO_AUTH_TOKEN"]);
  });

  it("uses a configured auth id with the environment token over an old environment id", async () => {
    vi.stubEnv("PLIVO_AUTH_ID", "old-malformed-id");
    vi.stubEnv("PLIVO_AUTH_TOKEN", AUTH_TOKEN);
    await provider.synthesize({ ...request, providerConfig: { authId: AUTH_ID } });
    const { url, init } = lastCall();
    expect(url).toContain(`/Account/${AUTH_ID}/`);
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Basic ${Buffer.from(`${AUTH_ID}:${AUTH_TOKEN}`).toString("base64")}`,
    );
  });

  it("requests 8 kHz mu-law for telephony", async () => {
    const result = await synthesizeTelephony(request);
    expect(lastCall().body.output_format).toEqual({
      container: "raw",
      encoding: "pcm_mulaw",
      sample_rate: 8_000,
    });
    expect(result).toMatchObject({ outputFormat: "ulaw_8000", sampleRate: 8_000 });
  });

  it("falls back to MP3 for voice notes", async () => {
    const result = await provider.synthesize({ ...request, target: "voice-note" });
    expect(lastCall().body.output_format.container).toBe("mp3");
    expect(result).toMatchObject({ outputFormat: "mp3", fileExtension: ".mp3" });
  });

  it("sends language and pace only when set", async () => {
    await provider.synthesize({
      ...request,
      providerConfig: { ...request.providerConfig, language: "hi", pace: 1.1 },
      providerOverrides: { voiceId: "voice-override" },
    });
    expect(lastCall().body).toMatchObject({
      voice_id: "voice-override",
      language: "hi",
      pace: 1.1,
    });
  });

  it("keeps configured credentials after the host resolves the provider config", async () => {
    vi.stubEnv("PLIVO_AUTH_ID", undefined);
    vi.stubEnv("PLIVO_AUTH_TOKEN", "env-token");
    const providerConfig = provider.resolveConfig?.({
      cfg: {},
      rawConfig: { providers: { plivo: { authId: AUTH_ID, apiKey: AUTH_TOKEN } } },
      timeoutMs: 30_000,
    });
    assert(providerConfig, "Expected resolved Plivo config");
    const expected = `Basic ${Buffer.from(`${AUTH_ID}:${AUTH_TOKEN}`).toString("base64")}`;

    await provider.synthesize({ ...request, providerConfig });
    expect(new Headers(lastCall().init.headers).get("authorization")).toBe(expected);

    vi.stubEnv("PLIVO_AUTH_TOKEN", undefined);
    expect(await provider.isConfiguredAsync?.({ providerConfig, timeoutMs: 5_000 })).toBe(true);
    fetchMock.mockClear().mockResolvedValueOnce(Response.json({ objects: [] }));
    await provider.listVoices?.({ providerConfig });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get("authorization")).toBe(expected);
  });

  it("reads credentials from the environment", async () => {
    vi.stubEnv("PLIVO_AUTH_ID", AUTH_ID);
    vi.stubEnv("PLIVO_AUTH_TOKEN", AUTH_TOKEN);
    expect(await provider.isConfiguredAsync?.({ providerConfig: {}, timeoutMs: 5_000 })).toBe(true);
  });

  it("is not configured without credentials", async () => {
    vi.stubEnv("PLIVO_AUTH_ID", undefined);
    vi.stubEnv("PLIVO_AUTH_TOKEN", undefined);
    expect(await provider.isConfiguredAsync?.({ providerConfig: {}, timeoutMs: 5_000 })).toBe(
      false,
    );
    expect(
      await provider.isConfiguredAsync?.({
        providerConfig: { authId: "not/an-id" },
        timeoutMs: 5_000,
      }),
    ).toBe(false);
  });

  it("names a malformed auth id when the host checks the provider", async () => {
    const ctx = { providerConfig: { authId: "not/an-id", apiKey: AUTH_TOKEN }, timeoutMs: 5_000 };
    await expect(provider.isConfiguredAsync?.(ctx)).rejects.toThrow(/auth ID is invalid/);
    expect(provider.isConfigured(ctx)).toBe(false);
  });

  it("says so when the auth id is malformed", async () => {
    await expect(
      provider.synthesize({
        ...request,
        providerConfig: { authId: "not/an-id", apiKey: AUTH_TOKEN },
      }),
    ).rejects.toThrow(/auth ID is invalid/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels the Koyal request when the turn is stopped", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          requestSignal = init.signal;
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const pending = provider.synthesize({ ...request, signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    // Checked right away, so the request timeout cannot satisfy this instead.
    expect(requestSignal?.aborted).toBe(true);
    await expect(pending).rejects.toThrow();
  });

  it("rejects an unsupported language", async () => {
    await expect(
      provider.synthesize({
        ...request,
        providerConfig: { ...request.providerConfig, language: "en" },
      }),
    ).rejects.toThrow(/language/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists voices with their languages", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        objects: [{ voice_id: "v1", name: "Meera", languages: ["hi"] }, { name: "no id" }],
      }),
    );
    const voices = await provider.listVoices?.({ providerConfig: request.providerConfig });
    expect(voices).toEqual([{ id: "v1", name: "Meera (hi)" }]);
    expect(lastCallUrl()).toBe(`https://api.plivo.com/v1/Account/${AUTH_ID}/TTS/Voices/`);
  });

  const lastCallUrl = () => (fetchMock.mock.calls[0] as [string])[0];
});

describe("finalizeStreamedWav", () => {
  it("fills in the RIFF and data sizes", () => {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(0xffffffff, 4);
    header.write("WAVE", 8, "ascii");
    header.write("data", 36, "ascii");
    header.writeUInt32LE(0xffffffff, 40);
    const wav = finalizeStreamedWav(Buffer.concat([header, Buffer.alloc(100)]));
    expect(wav.readUInt32LE(4)).toBe(136);
    expect(wav.readUInt32LE(40)).toBe(100);
  });

  it("leaves non-WAV data untouched", () => {
    const raw = Buffer.from("not a wav file at all, just some bytes here....");
    expect(finalizeStreamedWav(raw)).toBe(raw);
  });
});
