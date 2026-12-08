import fs from "node:fs/promises";
import path from "node:path";
import { readConfigFileSnapshot } from "openclaw/plugin-sdk/health";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech-core";
import type { LookupFn } from "openclaw/plugin-sdk/ssrf-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAISpeechProvider } from "./speech-provider.js";

const { lookup, transport } = vi.hoisted(() => ({
  lookup: vi.fn<LookupFn>(),
  transport: vi.fn<typeof fetch>(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...sdk,
    fetchWithSsrFGuard: (params: Parameters<typeof sdk.fetchWithSsrFGuard>[0]) =>
      sdk.fetchWithSsrFGuard({ ...params, lookupFn: lookup, fetchImpl: transport }),
  };
});

const provider = buildOpenAISpeechProvider();
const request: SpeechSynthesisRequest = {
  text: "private endpoint",
  cfg: {},
  providerConfig: {
    apiKey: "fixture-key",
    baseUrl: "http://kokoro.lan:8880/v1",
    model: "kokoro",
    voice: "af_heart",
  },
  target: "audio-file",
  timeoutMs: 1_000,
};

beforeEach(() => {
  lookup.mockReset().mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
  transport
    .mockReset()
    .mockImplementation(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }),
    );
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_TTS_BASE_URL"]) {
    vi.stubEnv(name, "");
    vi.stubEnv(name.toLowerCase(), "");
  }
});

afterEach(() => vi.unstubAllEnvs());

describe("configured OpenAI speech SSRF policy", () => {
  it.each(["kokoro.lan", "kokoro", "speech.example.com"])(
    "loads unchanged v2026.12.5 speech config and synthesizes through private DNS for %s",
    async (hostname) => {
      await withTempDir("openclaw-speech-ssrf-", async (directory) => {
        const configPath = path.join(directory, "openclaw.json");
        const baseUrl = `http://${hostname}:8880/v1`;
        const saved = JSON.stringify({
          tts: {
            provider: "openai",
            providers: { openai: { ...request.providerConfig, baseUrl } },
          },
        });
        await fs.writeFile(configPath, saved);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
        vi.stubEnv("OPENCLAW_STATE_DIR", directory);
        const snapshot = await readConfigFileSnapshot({
          observe: false,
          isolateEnv: true,
          pluginValidation: "core-only",
        });
        expect(snapshot.valid).toBe(true);
        expect(snapshot.issues).toEqual([]);
        const providerConfig = provider.resolveConfig!({
          cfg: snapshot.config,
          rawConfig: snapshot.config.tts ?? {},
          timeoutMs: request.timeoutMs,
        });
        const result = await provider.synthesize({
          ...request,
          cfg: snapshot.config,
          providerConfig,
        });
        expect(result.audioBuffer).toEqual(Buffer.from([1, 2, 3]));
        expect(transport).toHaveBeenCalledWith(
          `${baseUrl}/audio/speech`,
          expect.objectContaining({ method: "POST" }),
        );
        expect(await fs.readFile(configPath, "utf8")).toBe(saved);
      });
    },
  );

  it("rejects metadata DNS before sending a configured speech request", async () => {
    lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
    await expect(provider.synthesize(request)).rejects.toThrow(/private|internal|blocked/i);
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not trust a redirect to another private port", async () => {
    transport.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "http://kokoro.lan:8881/audio" } }),
    );
    await expect(provider.synthesize(request)).rejects.toThrow(/private|internal|blocked/i);
    expect(transport).toHaveBeenCalledOnce();
  });
});
