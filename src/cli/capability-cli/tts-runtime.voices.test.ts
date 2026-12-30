import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { runTtsConvert, runTtsVoices } from "./tts-runtime.js";

it("lists voices with a saved API key while preserving an explicit TTS key", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    },
    async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "elevenlabs:manual": {
            type: "api_key",
            provider: "elevenlabs",
            key: "synthetic-profile-key",
          },
        },
      });
      let expectedKey = "synthetic-profile-key";
      await withServer(
        (request, response) => {
          const authorized = request.headers["xi-api-key"] === expectedKey;
          response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              voices: authorized ? [{ voice_id: "saved-voice", name: "Saved voice" }] : [],
              has_more: false,
            }),
          );
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            tts: { provider: "elevenlabs", providers: { elevenlabs: { baseUrl } } },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);

          expectedKey = "synthetic-config-key";
          const explicit: OpenClawConfig = {
            tts: {
              provider: "elevenlabs",
              providers: { elevenlabs: { baseUrl, apiKey: expectedKey } },
            },
          };
          setRuntimeConfigSnapshot(explicit, explicit);
          await expect(runTtsVoices()).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);
        },
      );
    },
  ));

type SpeechFixture = {
  baseUrl: string;
  config: OpenClawConfig;
  requests: { key: unknown; url: string; body: string }[];
  responses: number[];
  blocked: string[];
  convert: (cfg?: OpenClawConfig, provider?: string) => ReturnType<typeof runTtsConvert>;
};

const savedKey = randomUUID().slice(0, 5);
const boundKey = "synthetic-bound-key";
const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(128)]);
const model = "eleven_multilingual_v2";

async function withSpeech(run: (fixture: SpeechFixture) => Promise<void>) {
  await withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        GOOGLE_API_KEY: undefined,
        GEMINI_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    },
    async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          ...Object.fromEntries(
            ["elevenlabs", "google", "openrouter"].map((provider) => [
              `${provider}:saved`,
              { type: "api_key" as const, provider, key: savedKey },
            ]),
          ),
          "elevenlabs:bound": { type: "api_key", provider: "elevenlabs", key: boundKey },
        },
      });
      const requests: SpeechFixture["requests"] = [];
      const responses: number[] = [];
      const blocked: string[] = [];
      const originalFetch = globalThis.fetch;
      const guard = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== "127.0.0.1") {
          blocked.push(url.href);
          throw new Error("Unexpected non-loopback request");
        }
        return originalFetch(input, init);
      });
      try {
        await withServer(
          (request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              requests.push({
                key: request.headers["xi-api-key"],
                url: request.url ?? "",
                body: Buffer.concat(chunks).toString(),
              });
              const status = responses.shift() ?? 200;
              response.writeHead(status, {
                "content-type": status === 200 ? "audio/mpeg" : "application/json",
              });
              response.end(
                status === 200
                  ? audio
                  : JSON.stringify({
                      message: `Service refused ${savedKey}; check account access.`,
                    }),
              );
            });
          },
          async (baseUrl) => {
            const config: OpenClawConfig = {
              auth: { order: { elevenlabs: ["elevenlabs:saved", "elevenlabs:bound"] } },
              agents: { defaults: { voiceModel: { fallbacks: [`elevenlabs/${model}`] } } },
              tts: {
                provider: "openai",
                providers: { elevenlabs: { baseUrl }, microsoft: { enabled: false } },
              },
            };
            await run({
              baseUrl,
              config,
              requests,
              responses,
              blocked,
              convert: async (cfg, provider) => {
                const effectiveConfig = cfg ?? config;
                await state.writeConfig(effectiveConfig);
                setRuntimeConfigSnapshot(effectiveConfig, effectiveConfig);
                return runTtsConvert({
                  text: "Check speech credentials",
                  transport: "local",
                  provider,
                });
              },
            });
          },
        );
      } finally {
        guard.mockRestore();
      }
    },
  );
}

it("recovers saved keys only for reached configured speech fallbacks", () =>
  withSpeech(async ({ config, requests, blocked, convert }) => {
    for (const fallbacks of [[], ["elevenlabs/scribe_v2"]]) {
      await expect(
        convert({ ...config, agents: { defaults: { voiceModel: { fallbacks } } } }),
      ).rejects.toThrow("microsoft: not configured");
      expect(requests).toEqual([]);
    }
    await expect(convert(config, "openai")).rejects.toThrow("openai: not configured");
    expect(requests).toEqual([]);
    for (const reference of [model, "eleven_monolingual_v1"]) {
      requests.length = 0;
      const result = await convert({
        ...config,
        agents: { defaults: { voiceModel: { fallbacks: [`elevenlabs/${reference}`] } } },
      });
      expect(result.provider).toBe("elevenlabs");
      expect(requests.map((request) => request.key)).toEqual([savedKey]);
      expect(JSON.parse(requests[0]!.body)).toMatchObject({ model_id: model });
      expect(await fs.readFile(result.outputs[0]!.path!)).toEqual(audio);
    }
    expect(blocked).toEqual([]);
  }));

it("preserves an explicit speech key over a saved key and model no-auth", () =>
  withSpeech(async ({ baseUrl, config, requests, convert }) => {
    const explicitKey = "synthetic-explicit-key";
    const result = await convert({
      ...config,
      models: {
        providers: {
          elevenlabs: {
            baseUrl,
            api: "openai-completions",
            auth: "none",
            apiKey: "elevenlabs:bound",
            models: [],
          },
        },
      },
      tts: {
        ...config.tts,
        providers: { ...config.tts?.providers, elevenlabs: { baseUrl, apiKey: explicitKey } },
      },
    });
    expect(result.provider).toBe("elevenlabs");
    expect(requests.map((request) => request.key)).toEqual([explicitKey]);
    expect(await fs.readFile(result.outputs[0]!.path!)).toEqual(audio);
  }));

it("keeps no-auth and model credentials scoped to the actual speech destination", () =>
  withSpeech(async ({ baseUrl, config, requests, blocked, convert }) => {
    const query = `${baseUrl}/speech?route=voice`;
    for (const [provider, voiceModel, modelUrl, speechUrl, auth, expectedKey, personaUrl] of [
      [
        "google",
        "gemini-2.5-flash-preview-tts",
        "https://generativelanguage.googleapis.com",
        undefined,
        "none",
        undefined,
      ],
      [
        "openrouter",
        "hexgrad/kokoro-82m",
        "https://openrouter.ai/v1",
        undefined,
        "none",
        undefined,
      ],
      ["elevenlabs", model, baseUrl, baseUrl, "none", undefined],
      ["elevenlabs", model, `${baseUrl}/model`, baseUrl, "none", savedKey],
      ["elevenlabs", model, `${query}/`, query, "api-key", savedKey],
      ["elevenlabs", model, query, query, "api-key", boundKey],
      ["elevenlabs", model, `${query}/`, baseUrl, "api-key", savedKey, `${query}/`],
    ] as const) {
      requests.length = 0;
      blocked.length = 0;
      const conversion = convert({
        ...config,
        agents: { defaults: { voiceModel: { fallbacks: [`${provider}/${voiceModel}`] } } },
        models: {
          providers: {
            [provider]: {
              baseUrl: modelUrl,
              api: "openai-completions",
              auth,
              ...(provider === "elevenlabs" ? { apiKey: "elevenlabs:bound" } : {}),
              models: [],
            },
          },
        },
        tts: {
          provider: "openai",
          providers: {
            [provider]: speechUrl ? { baseUrl: speechUrl } : {},
            microsoft: { enabled: false },
          },
          ...(personaUrl
            ? {
                persona: "reader",
                personas: {
                  reader: {
                    fallbackPolicy: "provider-defaults" as const,
                    providers: { elevenlabs: { baseUrl: personaUrl } },
                  },
                },
              }
            : {}),
        },
      });
      if (!expectedKey) {
        await expect.soft(conversion).rejects.toThrow(`${provider}: not configured`);
        expect.soft(requests).toEqual([]);
      } else {
        expect((await conversion).provider).toBe("elevenlabs");
        expect(requests.map((request) => request.key)).toEqual([expectedKey]);
        const url = new URL(requests[0]!.url, baseUrl);
        if (speechUrl === query || personaUrl) {
          expect(url.pathname).toBe("/speech");
          expect(url.searchParams.get("route")).toMatch(/^voice\/v1\/text-to-speech\//u);
        } else {
          expect(url.pathname).toMatch(/^\/v1\/text-to-speech\//u);
        }
      }
      expect.soft(blocked).toEqual([]);
    }
  }));

it("redacts a short saved key in CLI errors and retained failed attempts", () =>
  withSpeech(async ({ config, requests, responses, convert }) => {
    responses.push(403);
    const failure = await convert().catch((error: unknown) => error);
    if (!(failure instanceof Error)) {
      throw new Error("Expected a speech rejection");
    }
    expect(failure.message).toContain("403");
    expect(failure.message).toContain("check account access");
    expect.soft(failure.message).not.toContain(savedKey);
    expect(requests.map((request) => request.key)).toEqual([savedKey]);
    requests.length = 0;
    responses.push(403, 200);
    const nextModel = "eleven_flash_v2_5";
    const result = await convert({
      ...config,
      agents: {
        defaults: { voiceModel: { fallbacks: [`elevenlabs/${model}`, `elevenlabs/${nextModel}`] } },
      },
    });
    expect(result.provider).toBe("elevenlabs");
    expect(result.attempts).toMatchObject([
      { provider: "openai", outcome: "skipped" },
      { provider: "elevenlabs", outcome: "failed", error: expect.stringContaining("403") },
      { provider: "elevenlabs", outcome: "success" },
    ]);
    const diagnostic = result.attempts[1]!.error;
    expect(diagnostic).toContain("check account access");
    expect.soft(diagnostic).not.toContain(savedKey);
    expect(requests.map((request) => request.key)).toEqual([savedKey, savedKey]);
    for (const [index, expectedModel] of [model, nextModel].entries()) {
      expect(JSON.parse(requests[index]!.body)).toMatchObject({ model_id: expectedModel });
    }
    expect(await fs.readFile(result.outputs[0]!.path!)).toEqual(audio);
  }));
