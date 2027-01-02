import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import { runTtsPersonas, runTtsProviders, runTtsVoices } from "./tts-runtime.js";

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
