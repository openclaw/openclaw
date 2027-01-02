import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import { runTtsConvert, runTtsPersonas, runTtsProviders, runTtsVoices } from "./tts-runtime.js";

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
          const cfg: OpenClawConfig = {
            tts: { provider: "elevenlabs", providers: { elevenlabs: { baseUrl } } },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);
          const models = {
            providers: {
              elevenlabs: {
                baseUrl: baseUrl + "/",
                models: [],
                apiKey: "elevenlabs:manual",
              },
            },
          };
          cfg.models = models;
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toHaveLength(1);
          models.providers.elevenlabs.baseUrl = "https://models.example.test";
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).rejects.toThrow(
            "cannot be used at a different speech URL",
          );
          expect(received).toEqual(["synthetic-profile-key", "synthetic-profile-key"]);

          expectedKey = "synthetic-config-key";
          const explicit: OpenClawConfig = {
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
          for (const scope of ["matching", "root", "channel", "persona", "persona-key"] as const) {
            received.length = 0;
            expectedKey =
              scope === "persona-key" ? "synthetic-config-key" : "synthetic-profile-key";
            const tts = { providers: { elevenlabs: { baseUrl: baseUrl + "/different" } } };
            const config: OpenClawConfig = {
              models: {
                providers: {
                  elevenlabs: { baseUrl, models: [], apiKey: "elevenlabs:manual" },
                },
              },
              tts: {
                provider: "elevenlabs",
                providers: { elevenlabs: { baseUrl: baseUrl + "/" } },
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
              ...(scope === "channel" ? { channels: { telegram: { tts } } } : {}),
            };
            setRuntimeConfigSnapshot(config, config);
            const result = runTtsConvert({
              text: "Destination binding proof.",
              provider: "elevenlabs",
              transport: "local",
              ...(scope === "channel" ? { channel: "telegram" } : {}),
            });
            if (scope === "matching" || scope === "persona-key") {
              await expect(result).resolves.toMatchObject({ ok: true });
              expect(received).toEqual([expectedKey]);
            } else {
              await expect(result).rejects.toThrow("cannot be used at a different speech URL");
              expect(received).toEqual([]);
            }
          }
        },
      );
    },
  ));
