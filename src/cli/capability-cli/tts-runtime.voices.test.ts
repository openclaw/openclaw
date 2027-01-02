import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import {
  runTtsConvert,
  runTtsPersonas,
  runTtsProviders,
  runTtsStateMutation,
  runTtsVoices,
} from "./tts-runtime.js";

it("distinguishes malformed Gateway TTS provider lists from empty and populated lists", async () => {
  using rpc = vi.spyOn(await import("../../gateway/call.js"), "callGateway");
  const message =
    "Gateway tts.providers reply did not include a providers array. Try again, or contact the Gateway administrator if the problem persists.";
  for (const payload of [{}, null, undefined, [], { providers: null }, { providers: {} }]) {
    rpc.mockResolvedValueOnce(payload);
    const run = runTtsProviders("gateway");
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toMatchObject({ message, machineOutput: message });
  }
  rpc.mockResolvedValueOnce({ providers: [] });
  await expect(runTtsProviders("gateway")).resolves.toEqual({ providers: [] });
  rpc.mockResolvedValueOnce({ active: "test", providers: [{ id: "test", configured: true }] });
  expect((await runTtsProviders("gateway")).providers).toMatchObject([{ selected: true }]);
});

it("distinguishes malformed Gateway TTS persona lists from empty and populated lists", async () => {
  using rpc = vi.spyOn(await import("../../gateway/call.js"), "callGateway");
  const message =
    "Gateway tts.personas reply did not include a personas array. Try again, or contact the Gateway administrator if the problem persists.";
  for (const payload of [{}, null, undefined, [], { personas: null }, { personas: {} }]) {
    rpc.mockResolvedValueOnce(payload);
    const run = runTtsPersonas("gateway");
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toMatchObject({ message, machineOutput: message });
  }
  rpc.mockResolvedValueOnce({ active: null, personas: [] });
  await expect(runTtsPersonas("gateway")).resolves.toEqual({ active: null, personas: [] });
  rpc.mockResolvedValueOnce({ active: "narrator", personas: [{ id: "narrator" }] });
  expect((await runTtsPersonas("gateway")).personas).toMatchObject([{ id: "narrator" }]);
});

it.each([
  { capability: "tts.enable" as const, method: "tts.enable", valid: { enabled: true } },
  { capability: "tts.disable" as const, method: "tts.disable", valid: { enabled: false } },
])(
  "distinguishes malformed Gateway $method replies from valid state mutations",
  async ({ capability, method, valid }) => {
    using rpc = vi.spyOn(await import("../../gateway/call.js"), "callGateway");
    const message = `Gateway ${method} reply did not include a boolean enabled field. Try again, or contact the Gateway administrator if the problem persists.`;
    for (const payload of [{}, null, undefined, [], { enabled: "true" }, "ok"]) {
      rpc.mockResolvedValueOnce(payload);
      const run = runTtsStateMutation({ capability, transport: "gateway" });
      await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
      await expect(run).rejects.toMatchObject({ message, machineOutput: message });
    }
    rpc.mockResolvedValueOnce(valid);
    await expect(runTtsStateMutation({ capability, transport: "gateway" })).resolves.toEqual(valid);
  },
);

it("distinguishes malformed Gateway tts.setProvider replies from valid replies", async () => {
  using rpc = vi.spyOn(await import("../../gateway/call.js"), "callGateway");
  const message =
    "Gateway tts.setProvider reply did not include a provider string. Try again, or contact the Gateway administrator if the problem persists.";
  for (const payload of [{}, null, undefined, [], { provider: null }, { provider: 42 }]) {
    rpc.mockResolvedValueOnce(payload);
    const run = runTtsStateMutation({
      capability: "tts.set-provider",
      provider: "openai",
      transport: "gateway",
    });
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toMatchObject({ message, machineOutput: message });
  }
  rpc.mockResolvedValueOnce({ provider: "openai" });
  await expect(
    runTtsStateMutation({
      capability: "tts.set-provider",
      provider: "openai",
      transport: "gateway",
    }),
  ).resolves.toEqual({ provider: "openai" });
});

it("distinguishes malformed Gateway tts.setPersona replies from valid replies", async () => {
  using rpc = vi.spyOn(await import("../../gateway/call.js"), "callGateway");
  const message =
    "Gateway tts.setPersona reply did not include a persona string or null. Try again, or contact the Gateway administrator if the problem persists.";
  for (const payload of [{}, null, undefined, [], { persona: 42 }]) {
    rpc.mockResolvedValueOnce(payload);
    const run = runTtsStateMutation({
      capability: "tts.set-persona",
      persona: "work",
      transport: "gateway",
    });
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toMatchObject({ message, machineOutput: message });
  }
  rpc.mockResolvedValueOnce({ persona: null });
  await expect(
    runTtsStateMutation({ capability: "tts.set-persona", persona: null, transport: "gateway" }),
  ).resolves.toEqual({ persona: null });
  rpc.mockResolvedValueOnce({ persona: "work" });
  await expect(
    runTtsStateMutation({
      capability: "tts.set-persona",
      persona: "work",
      transport: "gateway",
    }),
  ).resolves.toEqual({ persona: "work" });
});

it("keeps saved speech keys scoped while preserving explicit keys and fallbacks", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        OPENAI_BASE_URL: undefined,
        OPENAI_TTS_BASE_URL: undefined,
        AZURE_SPEECH_KEY: undefined,
        AZURE_SPEECH_API_KEY: undefined,
        SPEECH_KEY: undefined,
        AZURE_SPEECH_REGION: undefined,
        SPEECH_REGION: undefined,
        AZURE_SPEECH_ENDPOINT: undefined,
        GOOGLE_API_KEY: undefined,
        GEMINI_API_KEY: undefined,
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
          "openai:manual": {
            type: "api_key",
            provider: "openai",
            key: "sk-synthetic-openai-profile",
          },
          "google:manual": {
            type: "api_key",
            provider: "google",
            key: "synthetic-google-profile",
          },
          "azure-speech:manual": {
            type: "api_key",
            provider: "azure-speech",
            key: "synthetic-azure-profile",
          },
        },
      });
      const plugins = { allow: ["elevenlabs", "openai", "google", "azure-speech", "feishu"] };
      let expectedKey = "synthetic-profile-key";
      const received: unknown[] = [];
      await withServer(
        (request, response) => {
          received.push(request.headers["xi-api-key"]);
          const authorized = request.headers["xi-api-key"] === expectedKey;
          if (request.method === "POST") {
            response.writeHead(authorized ? 200 : 401, { "content-type": "audio/mpeg" });
            response.end(Buffer.from([1, 2, 3]));
            return;
          }
          response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              voices: authorized ? [{ voice_id: "saved-voice", name: "Saved voice" }] : [],
              has_more: false,
            }),
          );
        },
        async (baseUrl) => {
          const models = {
            providers: {
              elevenlabs: { baseUrl, models: [], apiKey: "elevenlabs:manual" },
            },
          };
          const cfg: OpenClawConfig = {
            plugins,
            models,
            tts: { provider: "elevenlabs", providers: { elevenlabs: { baseUrl } } },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);
          models.providers.elevenlabs.baseUrl = baseUrl + "/";
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toHaveLength(1);
          models.providers.elevenlabs.baseUrl = "https://models.example.test";
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).rejects.toThrow(/saved Models key/);
          expect(received).toEqual(["synthetic-profile-key", "synthetic-profile-key"]);

          expectedKey = "synthetic-config-key";
          const explicit: OpenClawConfig = {
            plugins,
            models: cfg.models,
            tts: {
              provider: "elevenlabs",
              providers: { elevenlabs: { baseUrl, apiKey: expectedKey } },
            },
          };
          setRuntimeConfigSnapshot(explicit, explicit);
          await expect(runTtsVoices()).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);
          for (const scope of [
            "matching",
            "root",
            "channel",
            "persona",
            "persona-key",
            "builtin",
            "fallback",
          ] as const) {
            received.length = 0;
            expectedKey =
              scope === "persona-key" || scope === "fallback"
                ? "synthetic-config-key"
                : "synthetic-profile-key";
            const openai = scope === "builtin" || scope === "fallback";
            const tts = { providers: { elevenlabs: { baseUrl: baseUrl + "/different" } } };
            const config: OpenClawConfig = {
              plugins,
              models: {
                providers: {
                  elevenlabs: { baseUrl, models: [], apiKey: "elevenlabs:manual" },
                  ...(scope === "fallback"
                    ? { openai: { baseUrl, models: [], apiKey: "openai:manual" } }
                    : {}),
                },
              },
              tts: {
                provider: openai ? "openai" : "elevenlabs",
                providers: {
                  elevenlabs: {
                    baseUrl: baseUrl + "/",
                    ...(scope === "fallback" ? { apiKey: expectedKey } : {}),
                  },
                  ...(openai ? { openai: { baseUrl: baseUrl + "/different" } } : {}),
                },
                ...(scope === "root" ? tts : {}),
                ...(scope.startsWith("persona")
                  ? {
                      persona: "narrator",
                      personas: {
                        narrator: {
                          providers: {
                            elevenlabs: {
                              baseUrl: baseUrl + "/different",
                              ...(scope === "persona-key" ? { apiKey: expectedKey } : {}),
                            },
                          },
                        },
                      },
                    }
                  : {}),
              },
              ...(scope === "channel" ? { channels: { feishu: { tts } } } : {}),
            };
            setRuntimeConfigSnapshot(config, config);
            const result = runTtsConvert({
              text: "Destination binding proof.",
              ...(scope === "fallback" ? {} : { provider: openai ? "openai" : "elevenlabs" }),
              transport: "local",
              ...(scope === "channel" ? { channel: "feishu" } : {}),
            });
            if (scope === "matching" || scope === "persona-key" || scope === "fallback") {
              await expect(result).resolves.toMatchObject({ ok: true, provider: "elevenlabs" });
              expect(received).toEqual([expectedKey]);
            } else {
              await expect(result).rejects.toThrow(/saved Models key/);
              expect(received).toEqual([]);
            }
          }

          received.length = 0;
          const google: OpenClawConfig = {
            plugins,
            models: {
              providers: {
                google: {
                  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                  apiKey: "google:manual",
                  models: [],
                },
              },
            },
            tts: {
              provider: "google",
              providers: {
                google: {
                  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
                  model: "gemini-3.1-flash-tts-preview",
                },
              },
            },
          };
          setRuntimeConfigSnapshot(google, google);
          using fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: "audio/L16;codec=pcm;rate=24000",
                          data: Buffer.from([1, 0, 2, 0]).toString("base64"),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "google",
              transport: "local",
            }),
          ).resolves.toMatchObject({ ok: true, provider: "google" });
          expect(fetch).toHaveBeenCalledTimes(1);
          expect(fetch.mock.calls[0]?.[0]).toBe(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent",
          );
          expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-goog-api-key")).toBe(
            "synthetic-google-profile",
          );
          const builtin: OpenClawConfig = { plugins, tts: { provider: "openai" } };
          setRuntimeConfigSnapshot(builtin, builtin);
          fetch.mockResolvedValueOnce(
            new Response(Buffer.from([1, 2, 3]), {
              headers: { "content-type": "audio/mpeg" },
            }),
          );
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "openai",
              transport: "local",
            }),
          ).resolves.toMatchObject({ ok: true, provider: "openai" });
          expect(fetch.mock.calls[1]?.[0]).toBe("https://api.openai.com/v1/audio/speech");
          expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(
            "Bearer sk-synthetic-openai-profile",
          );
          process.env.OPENAI_BASE_URL = "https://models.example.test/v1";
          const environment: OpenClawConfig = {
            plugins,
            tts: {
              provider: "openai",
              providers: { openai: { baseUrl: process.env.OPENAI_BASE_URL } },
            },
          };
          setRuntimeConfigSnapshot(environment, environment);
          fetch.mockResolvedValueOnce(
            new Response(Buffer.from([1, 2, 3]), {
              headers: { "content-type": "audio/mpeg" },
            }),
          );
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "openai",
              transport: "local",
            }),
          ).resolves.toMatchObject({ ok: true, provider: "openai" });
          expect(fetch.mock.calls[2]?.[0]).toBe("https://models.example.test/v1/audio/speech");
          setRuntimeConfigSnapshot(builtin, builtin);
          fetch.mockResolvedValueOnce(
            new Response(Buffer.from([1, 2, 3]), {
              headers: { "content-type": "audio/mpeg" },
            }),
          );
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "openai",
              transport: "local",
            }),
          ).rejects.toThrow(/saved Models key/);
          expect(fetch).toHaveBeenCalledTimes(3);
          delete process.env.OPENAI_BASE_URL;

          const regional: OpenClawConfig = {
            plugins,
            tts: {
              provider: "azure-speech",
              providers: { "azure-speech": { region: "eastus" } },
              persona: "west",
              personas: {
                west: { providers: { "azure-speech": { region: "westus", baseUrl: null } } },
              },
            },
          };
          setRuntimeConfigSnapshot(regional, regional);
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "azure-speech",
              transport: "local",
            }),
          ).rejects.toThrow(/saved Models key/);
          expect(fetch).toHaveBeenCalledTimes(3);
          const matchingRegion: OpenClawConfig = {
            ...regional,
            tts: { provider: "azure-speech", providers: { "azure-speech": { region: "eastus" } } },
          };
          setRuntimeConfigSnapshot(matchingRegion, matchingRegion);
          await expect(
            runTtsConvert({
              text: "Destination binding proof.",
              provider: "azure-speech",
              transport: "local",
            }),
          ).resolves.toMatchObject({ ok: true, provider: "azure-speech" });
          expect(fetch.mock.calls[3]?.[0]).toBe(
            "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1",
          );
          expect(
            new Headers(fetch.mock.calls[3]?.[1]?.headers).get("ocp-apim-subscription-key"),
          ).toBe("synthetic-azure-profile");
          const catalog: OpenClawConfig = {
            ...google,
            tts: { provider: "google", providers: { google: { baseUrl } } },
          };
          setRuntimeConfigSnapshot(catalog, catalog);
          expect((await runTtsVoices("google")).length).toBeGreaterThan(0);
          expect(fetch).toHaveBeenCalledTimes(4);
          expect(received).toEqual([]);
        },
      );
    },
  ));
