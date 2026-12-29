import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import * as elevenlabsConfig from "../../../extensions/elevenlabs/config-api.js";
import * as authProfiles from "../../agents/auth-profiles/oauth.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import * as providerAuth from "../../plugins/provider-auth-availability.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as ttsRuntime from "../../tts/tts.js";
import { runTtsConvert, runTtsVoices } from "./tts-runtime.js";

it("uses saved keys for voice listing and fallback speech while preserving explicit keys", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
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
      const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(128)]);
      let synthesisRequests = 0;
      await withServer(
        (request, response) => {
          const authorized = request.headers["xi-api-key"] === expectedKey;
          if (request.method === "POST") {
            synthesisRequests++;
            response.writeHead(authorized ? 200 : 401, { "content-type": "audio/mpeg" });
            response.end(authorized ? audio : "Unauthorized");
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
          for (const apiKey of [undefined, "synthetic-config-key"]) {
            expectedKey = apiKey ?? "synthetic-profile-key";
            const cfg: OpenClawConfig = {
              agents: {
                defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
              },
              tts: {
                provider: "openai",
                providers: { elevenlabs: { baseUrl, ...(apiKey ? { apiKey } : {}) } },
              },
            };
            await state.writeConfig(cfg);
            setRuntimeConfigSnapshot(cfg, cfg);
            const result = await runTtsConvert({ text: "Check my fallback", transport: "local" });
            expect(result).toMatchObject({
              provider: "elevenlabs",
              attempts: [
                { provider: "openai", outcome: "skipped", reasonCode: "not_configured" },
                { provider: "elevenlabs", outcome: "success" },
              ],
            });
            expect(await fs.readFile(result.outputs[0]?.path ?? "")).toEqual(audio);
            expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(cfg);

            const voicesConfig = { ...cfg, tts: { ...cfg.tts, provider: "elevenlabs" } };
            setRuntimeConfigSnapshot(voicesConfig, voicesConfig);
            await expect(runTtsVoices(apiKey ? undefined : "elevenlabs")).resolves.toEqual([
              { id: "saved-voice", name: "Saved voice" },
            ]);
            setRuntimeConfigSnapshot(cfg, cfg);
            await expect(
              runTtsConvert({ text: "Check my fallback", transport: "local", provider: "openai" }),
            ).rejects.toThrow("openai: not configured");
          }
          expect(synthesisRequests).toBe(2);
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              "openai:oauth": {
                type: "oauth",
                provider: "openai",
                access: "synthetic-expired-access",
                refresh: "synthetic-refresh",
                expires: 1,
              },
            },
          });
          const cfg: OpenClawConfig = {
            tts: {
              provider: "elevenlabs",
              providers: { elevenlabs: { baseUrl, apiKey: expectedKey }, openai: {} },
            },
          };
          setRuntimeConfigSnapshot(cfg, cfg);
          const profileLookup = vi
            .spyOn(authProfiles, "resolveApiKeyForProfile")
            .mockRejectedValue(new Error("Unexpected OAuth lookup"));
          try {
            await expect(
              runTtsConvert({ text: "Check my primary", transport: "local" }),
            ).resolves.toMatchObject({ provider: "elevenlabs" });
            expect(profileLookup).not.toHaveBeenCalled();
          } finally {
            profileLookup.mockRestore();
          }
        },
      );
    },
  ));

it("does no fallback readiness or saved-key lookup after successful OpenAI speech", async () =>
  withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    },
    async (state) => {
      const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(128)]);
      let requests = 0;
      await withServer(
        (request, response) => {
          expect(request.headers.authorization).toBe("Bearer synthetic-primary-key");
          requests++;
          response.writeHead(200, { "content-type": "audio/mpeg" });
          response.end(audio);
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            agents: {
              defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
            },
            tts: {
              provider: "openai",
              providers: {
                openai: { apiKey: "synthetic-primary-key", baseUrl },
                elevenlabs: {},
              },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          const lookup = vi.spyOn(providerAuth, "resolveProviderAuthProfileApiKey");
          const readiness = vi.spyOn(ttsRuntime, "isTtsProviderConfiguredAsync");
          const shellProfile = vi.spyOn(
            elevenlabsConfig,
            "resolveElevenLabsApiKeyWithProfileFallback",
          );
          try {
            const result = await runTtsConvert({ text: "Use my primary", transport: "local" });
            expect(result).toMatchObject({
              provider: "openai",
              attempts: [{ provider: "openai", outcome: "success" }],
            });
            expect(await fs.readFile(result.outputs[0]?.path ?? "")).toEqual(audio);
            expect(requests).toBe(1);
            expect(lookup).not.toHaveBeenCalled();
            expect(readiness).not.toHaveBeenCalled();
            expect(shellProfile).not.toHaveBeenCalled();
          } finally {
            lookup.mockRestore();
            readiness.mockRestore();
            shellProfile.mockRestore();
          }
        },
      );
    },
  ));
