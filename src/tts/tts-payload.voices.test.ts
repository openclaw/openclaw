import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { listSpeechVoices } from "./tts-payload.js";

it("lists voices with a saved key while preserving explicit and alias-configured keys", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        AZURE_SPEECH_KEY: undefined,
        AZURE_API_KEY: undefined,
      },
    },
    async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "elevenlabs:manual": {
            type: "api_key",
            provider: "elevenlabs",
            key: "saved-profile-key",
          },
          "azure-speech:manual": {
            type: "api_key",
            provider: "azure-speech",
            key: "saved-azure-key",
          },
        },
      });

      let expectedElevenLabsKey = "saved-profile-key";
      let expectedAzureKey = "saved-azure-key";

      await withServer(
        (request, response) => {
          if (request.url?.startsWith("/cognitiveservices/")) {
            const authorized = request.headers["ocp-apim-subscription-key"] === expectedAzureKey;
            response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
            response.end(
              authorized
                ? JSON.stringify([
                    {
                      ShortName: "azure-voice",
                      DisplayName: "Azure Voice",
                      Locale: "en-US",
                    },
                  ])
                : "[]",
            );
            return;
          }
          const authorized = request.headers["xi-api-key"] === expectedElevenLabsKey;
          response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              voices: authorized ? [{ voice_id: "saved-voice", name: "Saved voice" }] : [],
              has_more: false,
            }),
          );
        },
        async (baseUrl) => {
          // 1. Saved-only layout: no key anywhere in config; the store supplies it.
          const savedOnly: OpenClawConfig = {
            tts: { providers: { elevenlabs: { baseUrl } } },
          };
          await state.writeConfig(savedOnly);
          setRuntimeConfigSnapshot(savedOnly, savedOnly);
          await expect(
            listSpeechVoices({ provider: "elevenlabs", cfg: savedOnly }),
          ).resolves.toEqual([{ id: "saved-voice", name: "Saved voice" }]);

          // 2. Explicit request key outranks the store: the stub rejects the
          //    unknown explicit key with 401, proving the saved key was not used.
          await expect(
            listSpeechVoices({
              provider: "elevenlabs",
              cfg: savedOnly,
              apiKey: "explicit-request-key",
            }),
          ).rejects.toThrow();

          // 3. Provider-configured key (tts.providers.elevenlabs.apiKey) outranks the store.
          expectedElevenLabsKey = "configured-tts-key";
          const configured: OpenClawConfig = {
            tts: { providers: { elevenlabs: { baseUrl, apiKey: "configured-tts-key" } } },
          };
          await state.writeConfig(configured);
          setRuntimeConfigSnapshot(configured, configured);
          await expect(
            listSpeechVoices({ provider: "elevenlabs", cfg: configured }),
          ).resolves.toEqual([{ id: "saved-voice", name: "Saved voice" }]);
          expectedElevenLabsKey = "saved-profile-key";

          // 4. Alias-configured key: azure-speech requested, key stored under the
          //    "azure" alias — the configured account must win over the saved one.
          expectedAzureKey = "configured-azure-key";
          const aliasConfigured: OpenClawConfig = {
            tts: { providers: { azure: { baseUrl, apiKey: "configured-azure-key" } } },
          };
          await state.writeConfig(aliasConfigured);
          setRuntimeConfigSnapshot(aliasConfigured, aliasConfigured);
          await expect(
            listSpeechVoices({ provider: "azure-speech", cfg: aliasConfigured }),
          ).resolves.toMatchObject([{ id: "azure-voice", name: "Azure Voice" }]);
          expectedAzureKey = "saved-azure-key";
        },
      );
    },
  ));

it("preserves xAI's environment-key precedence over a saved profile", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        XAI_API_KEY: "env-xai-key",
      },
    },
    async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "xai:manual": { type: "api_key", provider: "xai", key: "saved-xai-key" },
        },
      });

      const expected = "env-xai-key";
      await withServer(
        (request, response) => {
          const authorized = request.headers.authorization === `Bearer ${expected}`;
          response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              voices: authorized ? [{ voice_id: "xai-voice", name: "Xai Voice" }] : [],
            }),
          );
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            tts: { providers: { xai: { baseUrl } } },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          // Environment key wins over the saved profile (#103446 ordering).
          await expect(listSpeechVoices({ provider: "xai", cfg })).resolves.toMatchObject([
            { id: "xai-voice" },
          ]);
        },
      );
    },
  ));
