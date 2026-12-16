import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { runTtsConvert, runTtsVoices } from "./tts-runtime.js";

it("keeps voice listing and speech aliases on eligible accounts and preserves explicit keys", async () =>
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
          "elevenlabs:limited": {
            type: "api_key",
            provider: "elevenlabs",
            key: "synthetic-limited-key",
          },
          "elevenlabs:manual": {
            type: "api_key",
            provider: "elevenlabs",
            key: "synthetic-profile-key",
          },
        },
        usageStats: {
          "elevenlabs:limited": {
            cooldownUntil: Date.now() + 60_000,
            cooldownReason: "rate_limit",
            cooldownModel: "eleven_flash_v2",
          },
        },
      });
      let expectedKey = "synthetic-profile-key";
      await withServer(
        (request, response) => {
          const authorized = request.headers["xi-api-key"] === expectedKey;
          if (request.method === "POST" && authorized) {
            response.writeHead(200, { "content-type": "audio/mpeg" });
            response.end(Buffer.from("ID3synthetic-audio"));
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
            auth: { order: { elevenlabs: ["elevenlabs:limited", "elevenlabs:manual"] } },
            tts: {
              provider: "elevenlabs",
              providers: { elevenlabs: { baseUrl, modelId: "eleven_multilingual_v2" } },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(runTtsVoices("elevenlabs")).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);

          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(
            runTtsConvert({
              text: "hello",
              provider: "elevenlabs",
              modelId: "eleven_turbo_v2",
              transport: "local",
            }),
          ).resolves.toMatchObject({ ok: true });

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
