import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import * as authProfiles from "../../agents/auth-profiles/oauth.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import * as providerAuth from "../../plugins/provider-auth-availability.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withOwnedTtsRequest } from "../../tts/tts-synthesis-support.js";
import * as ttsSynthesis from "../../tts/tts-synthesis.js";
import * as ttsRuntime from "../../tts/tts.js";
import { runTtsConvert, runTtsVoices } from "./tts-runtime.js";

it("preserves cold speech fallbacks and admits only supported voice models in local conversion", async () =>
  withOpenClawTestState(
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
          "elevenlabs:manual": {
            type: "api_key",
            provider: "elevenlabs",
            key: "synthetic-profile-key",
          },
        },
      });
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
        (url instanceof Request ? url.url : url.toString()).includes(":generateContent")
          ? Response.json({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: "AAAAAA==" } }],
                  },
                },
              ],
            })
          : new Response(new Uint8Array([73, 68, 51, 0]), {
              headers: { "content-type": "audio/mpeg" },
            }),
      );
      const lookup = vi.spyOn(providerAuth, "resolveProviderAuthProfileApiKey");
      try {
        for (const model of ["scribe_v2", "eleven_multilingual_v2", "eleven_monolingual_v1"]) {
          const conversionConfig: OpenClawConfig = {
            agents: { defaults: { voiceModel: { fallbacks: [`elevenlabs/${model}`] } } },
            tts: { provider: "openai", providers: { microsoft: { enabled: false } } },
          };
          await state.writeConfig(conversionConfig);
          setRuntimeConfigSnapshot(conversionConfig, conversionConfig);
          lookup.mockClear();
          fetchMock.mockClear();
          if (model === "scribe_v2") {
            await expect(
              runTtsConvert({ text: "Only use speech models", transport: "local" }),
            ).rejects.toThrow("microsoft: not configured");
            expect(lookup.mock.calls.map(([params]) => params.provider)).not.toContain(
              "elevenlabs",
            );
            expect(fetchMock).not.toHaveBeenCalled();
          } else {
            const result = await runTtsConvert({
              text: "Only use speech models",
              transport: "local",
            });
            expect(result).toMatchObject({
              provider: "elevenlabs",
              attempts: [
                { provider: "openai", outcome: "skipped", reasonCode: "not_configured" },
                { provider: "elevenlabs", outcome: "success" },
              ],
            });
            expect(lookup).toHaveBeenCalledWith(
              expect.objectContaining({ provider: "elevenlabs" }),
            );
            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [url, init] = fetchMock.mock.calls[0]!;
            expect(url).toMatch(/^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\//u);
            expect(new Headers(init?.headers).get("xi-api-key")).toBe("synthetic-profile-key");
            const body = init?.body;
            if (typeof body !== "string") {
              throw new Error("Expected a JSON string request body");
            }
            expect(JSON.parse(body)).toMatchObject({
              text: "Only use speech models",
              model_id: "eleven_multilingual_v2",
            });
          }
          expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(conversionConfig);
        }
        for (const [provider, model, baseUrl] of [
          ["google", "gemini-2.5-flash-preview-tts", "https://generativelanguage.googleapis.com"],
          ["openrouter", "hexgrad/kokoro-82m", "https://openrouter.ai/v1"],
        ] as const) {
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              [`${provider}:manual`]: {
                type: "api_key",
                provider,
                key: "synthetic-profile-key",
              },
            },
          });
          const cfg: OpenClawConfig = {
            models: {
              providers: {
                [provider]: { baseUrl, api: "openai-completions", auth: "none", models: [] },
              },
            },
            agents: { defaults: { voiceModel: { fallbacks: [`${provider}/${model}`] } } },
            tts: { provider: "openai", providers: { microsoft: { enabled: false } } },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          lookup.mockClear();
          fetchMock.mockClear();
          await expect
            .soft(
              runTtsConvert({
                text: "Keep the inherited route unauthenticated",
                transport: "local",
              }),
            )
            .rejects.toThrow(`${provider}: not configured`);
          expect.soft(lookup.mock.calls.map(([params]) => params.provider)).not.toContain(provider);
          expect.soft(fetchMock).not.toHaveBeenCalled();
          expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(cfg);
        }
      } finally {
        lookup.mockRestore();
        fetchMock.mockRestore();
      }
      const cfg: OpenClawConfig = {
        models: {
          providers: {
            "custom-text": {
              baseUrl: "https://example.test/v1",
              api: "openai-completions",
              auth: "none",
              models: [
                {
                  id: "chat",
                  name: "Chat",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 4096,
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
        agents: { defaults: { voiceModel: { primary: "openai/gpt-4o-mini-tts" } } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      const providers = await withOwnedTtsRequest(
        {
          text: "Keep my fallback",
          cfg,
          prefsPath: state.statePath("tts.json"),
          additionalProviderIds: ["openai", "OPENAI"],
        },
        (setup) => {
          if ("error" in setup) {
            throw new Error(setup.error);
          }
          return setup.providers.map(({ provider }) => provider);
        },
      );
      expect(providers).toContain("microsoft");
      expect(providers[0]).toBe("openai");
      expect(providers.filter((provider) => provider === "openai")).toHaveLength(1);
    },
  ));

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
      let synthesisFailure: string | undefined;
      const synthesisKeys: unknown[] = [];
      await withServer(
        (request, response) => {
          const authorized = request.headers["xi-api-key"] === expectedKey;
          if (request.method === "POST") {
            synthesisRequests++;
            synthesisKeys.push(request.headers["xi-api-key"]);
            if (synthesisFailure) {
              response.writeHead(403, { "content-type": "application/json" });
              response.end(JSON.stringify({ message: synthesisFailure }));
              return;
            }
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
              "elevenlabs:first": {
                type: "api_key",
                provider: "elevenlabs",
                key: "synthetic-first-profile-key",
              },
              "elevenlabs:bound": {
                type: "api_key",
                provider: "elevenlabs",
                key: "synthetic-bound-profile-key",
              },
            },
          });
          const bindingConfig: OpenClawConfig = {
            auth: { order: { elevenlabs: ["elevenlabs:first", "elevenlabs:bound"] } },
            models: {
              providers: {
                elevenlabs: { baseUrl, apiKey: "elevenlabs:bound", models: [] },
              },
            },
            agents: {
              defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
            },
            tts: { provider: "openai", providers: { elevenlabs: { baseUrl } } },
          };
          const previousExpectedKey = expectedKey;
          for (const [
            apiKey,
            modelBaseUrl,
            selectedKey,
            speechBaseUrl = baseUrl,
            authMode = "api-key",
            directKey,
          ] of [
            ["elevenlabs:bound", baseUrl, "synthetic-bound-profile-key"],
            ["elevenlabs:bound", `${baseUrl}/model-route`, "synthetic-first-profile-key"],
            ["synthetic-model-key", baseUrl, "synthetic-model-key"],
            ["synthetic-model-key", `${baseUrl}/model-route`, "synthetic-first-profile-key"],
            [
              "elevenlabs:bound",
              `${baseUrl}/speech?route=voice/`,
              "synthetic-first-profile-key",
              `${baseUrl}/speech?route=voice`,
            ],
            [
              "elevenlabs:bound",
              `${baseUrl}/speech?route=voice`,
              "synthetic-bound-profile-key",
              `${baseUrl}/speech?route=voice`,
            ],
            [
              "elevenlabs:bound",
              `${baseUrl}/speech/`,
              "synthetic-bound-profile-key",
              `${baseUrl}/speech/`,
            ],
            ["elevenlabs:bound", baseUrl, undefined, baseUrl, "none"],
            [
              "elevenlabs:bound",
              `${baseUrl}/model-route`,
              "synthetic-first-profile-key",
              baseUrl,
              "none",
            ],
            [
              "elevenlabs:bound",
              baseUrl,
              "synthetic-direct-key",
              baseUrl,
              "none",
              "synthetic-direct-key",
            ],
          ] as const) {
            const cfg: OpenClawConfig = {
              ...bindingConfig,
              models: {
                providers: {
                  elevenlabs: {
                    baseUrl: modelBaseUrl,
                    apiKey,
                    auth: authMode,
                    ...(authMode === "none" ? { api: "openai-completions" as const } : {}),
                    models: [],
                  },
                },
              },
              tts: {
                provider: "openai",
                providers: {
                  elevenlabs: {
                    baseUrl: speechBaseUrl,
                    ...(directKey ? { apiKey: directKey } : {}),
                  },
                  microsoft: { enabled: false },
                },
              },
            };
            await state.writeConfig(cfg);
            setRuntimeConfigSnapshot(cfg, cfg);
            await expect(
              ttsRuntime.isTtsProviderConfiguredAsync(
                ttsRuntime.resolveTtsConfig(cfg),
                "elevenlabs",
                cfg,
              ),
            ).resolves.toBe(Boolean(directKey));
            expectedKey = selectedKey ?? "synthetic-bound-profile-key";
            const before = synthesisKeys.length;
            const conversion = runTtsConvert({
              text: "Use the account for this speech destination",
              transport: "local",
            });
            if (selectedKey === undefined) {
              await expect(conversion).rejects.toThrow(
                "elevenlabs: not configured; microsoft: not configured",
              );
              expect(synthesisKeys.slice(before)).toEqual([]);
            } else {
              const result = await conversion;
              expect(synthesisKeys.slice(before)).toEqual([selectedKey]);
              expect(result).toMatchObject({ provider: "elevenlabs" });
              expect(await fs.readFile(result.outputs[0]?.path ?? "")).toEqual(audio);
            }
            expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(cfg);
          }
          for (const keySource of ["model", "profile"] as const) {
            const opaqueKey = keySource === "profile" ? randomUUID().slice(0, 5) : randomUUID();
            if (keySource === "profile") {
              await state.writeAuthProfiles({
                version: 1,
                profiles: {
                  "elevenlabs:first": { type: "api_key", provider: "elevenlabs", key: opaqueKey },
                },
              });
            }
            const message = `Service refused ${opaqueKey}; check account access.`;
            const echoConfig: OpenClawConfig = {
              ...bindingConfig,
              models: {
                providers: {
                  elevenlabs: {
                    baseUrl,
                    ...(keySource === "model"
                      ? { apiKey: opaqueKey, auth: "api-key" as const }
                      : {}),
                    models: [],
                  },
                },
              },
              tts: {
                provider: "openai",
                providers: { elevenlabs: { baseUrl }, microsoft: { enabled: false } },
              },
            };
            await state.writeConfig(echoConfig);
            setRuntimeConfigSnapshot(echoConfig, echoConfig);
            expect(redactSensitiveText(message)).toBe(message);
            expectedKey = opaqueKey;
            synthesisFailure = message;
            const synthesis = vi.spyOn(ttsSynthesis, "textToSpeechCore");
            const beforeEcho = synthesisKeys.length;
            try {
              const failure = await runTtsConvert({
                text: "Keep rejected credentials out of diagnostics",
                transport: "local",
              }).catch((error: unknown) => error);
              expect(failure).toBeInstanceOf(Error);
              expect(synthesis).toHaveBeenCalledTimes(1);
              const observed = synthesis.mock.results[0];
              if (observed?.type !== "return") {
                throw new Error("Expected the actual synthesis result");
              }
              const retained = await observed.value;
              expect(retained).toMatchObject({
                success: false,
                attempts: [
                  { provider: "openai", outcome: "skipped", reasonCode: "not_configured" },
                  {
                    provider: "elevenlabs",
                    outcome: "failed",
                    reasonCode: "provider_error",
                    error: expect.stringContaining("ElevenLabs API error (403)"),
                  },
                  { provider: "microsoft", outcome: "skipped", reasonCode: "not_configured" },
                ],
              });
              const diagnostic = retained.attempts?.find(
                (attempt) => attempt.provider === "elevenlabs",
              )?.error;
              expect(String(failure)).toContain("check account access");
              expect(diagnostic).toContain("check account access");
              expect.soft(String(failure)).not.toContain(opaqueKey);
              expect.soft(diagnostic).not.toContain(opaqueKey);
              expect(synthesisKeys.slice(beforeEcho)).toEqual([opaqueKey]);
              expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(echoConfig);
            } finally {
              synthesis.mockRestore();
              synthesisFailure = undefined;
              expectedKey = previousExpectedKey;
            }
          }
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

it("reports rejected fallback bindings without hiding the next attempt or exposing keys", async () =>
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
          "other:voice": { type: "api_key", provider: "other", key: "synthetic-private-key" },
        },
      });
      let requests = 0;
      await withServer(
        (_request, response) => {
          requests++;
          response.writeHead(401);
          response.end("Unexpected request");
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            models: {
              providers: { elevenlabs: { baseUrl, apiKey: "other:voice", models: [] } },
            },
            agents: {
              defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
            },
            tts: {
              provider: "openai",
              providers: { elevenlabs: { baseUrl }, microsoft: { enabled: false } },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          const result = await runTtsConvert({
            text: "Explain the rejected key",
            transport: "local",
          }).catch((error: unknown) => error);
          expect(result).toBeInstanceOf(Error);
          expect(String(result)).toContain("Per-entry apiKey");
          expect(String(result)).toContain("not compatible");
          expect(String(result)).toContain("Use a compatible provider auth alias");
          expect(String(result)).toContain("microsoft: not configured");
          expect(String(result)).not.toContain("synthetic-private-key");
          expect(requests).toBe(0);
          expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(cfg);
          for (const credential of [
            { type: "token" as const, provider: "other", token: "synthetic-private-key" },
            {
              type: "oauth" as const,
              provider: "other",
              access: "synthetic-private-key",
              refresh: "synthetic-unused-refresh",
              expires: 1,
            },
          ]) {
            await state.writeAuthProfiles({ version: 1, profiles: { "other:voice": credential } });
            const lookup = vi
              .spyOn(authProfiles, "resolveApiKeyForProfile")
              .mockRejectedValue(new Error("Unexpected non-API credential resolution"));
            try {
              await expect(
                runTtsConvert({
                  text: "Do not refresh another credential class",
                  transport: "local",
                }),
              ).rejects.toThrow("requires an API-key profile");
              expect(lookup).not.toHaveBeenCalled();
              expect(requests).toBe(0);
            } finally {
              lookup.mockRestore();
            }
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
          const elevenlabsConfig = await loadBundledPluginFacade<{
            resolveElevenLabsApiKeyWithProfileFallback: () => string | null;
          }>({ pluginId: "elevenlabs", artifactBasename: "config-api.js" });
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
