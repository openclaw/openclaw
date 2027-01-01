import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { connectUserModelAccount, listUserModelAccounts } from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { listSpeechVoices } from "./tts-payload.js";
import { isTtsProviderConfiguredAsync } from "./tts-provider-resolution.js";
import { resolveExplicitTtsOverridesAsync } from "./tts-request.js";
import { resolveTtsConfig } from "./tts-settings.js";
import { streamSpeech } from "./tts-streaming.js";
import { synthesizeSpeech, synthesizeTalkSpeech } from "./tts-synthesis.js";
import { textToSpeechTelephony } from "./tts-telephony.js";

const text = "Hello there.";
const apiKey = (key: string, provider = "elevenlabs") => ({
  type: "api_key" as const,
  provider,
  key,
});

function saveKey(state: OpenClawTestState, key: string, agentId?: string) {
  return state.writeAuthProfiles(
    { version: 1, profiles: { "elevenlabs:manual": apiKey(key) } },
    agentId,
  );
}

function withSpeech(
  options: {
    provider?: string;
    configKey?: string;
    envKey?: string;
    refuse?: boolean;
    reflectedError?: string;
    twoAgents?: boolean;
    workingOpenai?: boolean;
    apiProvider?: "openai" | "elevenlabs" | "azure-speech" | "minimax";
  },
  run: (context: {
    cfg: OpenClawConfig;
    baseUrl: string;
    keys: unknown[];
    state: OpenClawTestState;
  }) => Promise<void>,
) {
  return withOpenClawTestState(
    {
      env: {
        ELEVENLABS_API_KEY: options.apiProvider === "openai" ? undefined : options.envKey,
        XI_API_KEY: undefined,
        OPENAI_API_KEY: options.apiProvider === "openai" ? options.envKey : undefined,
        AZURE_SPEECH_KEY: undefined,
        AZURE_SPEECH_API_KEY: undefined,
        SPEECH_KEY: undefined,
        AZURE_SPEECH_REGION: undefined,
        SPEECH_REGION: undefined,
        AZURE_SPEECH_ENDPOINT: undefined,
        MINIMAX_API_KEY: undefined,
        MINIMAX_OAUTH_TOKEN: undefined,
        MINIMAX_CODE_PLAN_KEY: undefined,
        MINIMAX_CODING_API_KEY: undefined,
        MINIMAX_API_HOST: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    },
    async (state) => {
      const keys: unknown[] = [];
      await withServer(
        (request, response) => {
          keys.push(
            request.headers["xi-api-key"] ??
              request.headers["ocp-apim-subscription-key"] ??
              request.headers.authorization?.replace(/^Bearer /u, ""),
          );
          if (options.reflectedError) {
            response.writeHead(403, { "content-type": "application/json" });
            response.end(JSON.stringify({ message: options.reflectedError }));
          } else if (options.refuse) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ detail: { message: "Invalid API key" } }));
          } else if (request.method === "GET") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ voices: [], has_more: false }));
          } else if (options.apiProvider === "minimax") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({ data: { audio: Buffer.alloc(2048, 1).toString("hex") } }),
            );
          } else {
            response.writeHead(200, { "content-type": "audio/mpeg" });
            response.end(Buffer.alloc(2048, 1));
          }
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            agents: { entries: { main: {}, ...(options.twoAgents ? { work: {} } : {}) } },
            plugins: {
              allow: options.apiProvider
                ? ["elevenlabs", options.apiProvider]
                : options.workingOpenai
                  ? ["elevenlabs", "openai"]
                  : ["elevenlabs"],
            },
            tts: {
              ...(options.provider ? { provider: options.provider } : {}),
              providers: {
                ...(options.workingOpenai
                  ? { openai: { baseUrl, apiKey: "synthetic-openai" } }
                  : {}),
                [options.apiProvider ?? "elevenlabs"]: {
                  baseUrl,
                  ...(options.configKey ? { apiKey: options.configKey } : {}),
                },
              },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await run({ cfg, baseUrl, keys, state });
        },
      );
    },
  );
}

describe("speech with saved API keys", () => {
  afterEach(clearRuntimeConfigSnapshot);

  it.each([
    ["openai", "matching", "api_key", "bound-key", "bound-key"],
    ["elevenlabs", "matching", "api_key", "bound-key", "bound-key"],
    ["minimax", "inherited", "api_key", "bound-key", "bound-key"],
    ["minimax", "matching", "api_key", "bound-key", "bound-key"],
    ["minimax", "shared-explicit", "api_key", "bound-key", "bound-key"],
    ["minimax", "shared-env", "api_key", "bound-key", "bound-key"],
    ["minimax", "shared-persona", "api_key", "bound-key", "bound-key"],
    ["openai", "different", "api_key", "bound-key", "ordered-key"],
    ["openai", "matching", "token", "bound-token", undefined],
    ["openai", "matching", "api_key", "", undefined],
  ] as const)("honors %s %s %s binding with key '%s'", (provider, endpoint, type, key, expected) =>
    withSpeech(
      { provider: provider === "elevenlabs" ? provider : "unavailable", apiProvider: provider },
      async ({ cfg, baseUrl, keys, state }) => {
        const connection = endpoint === "inherited" ? "minimax-portal" : provider;
        const model =
          provider === "minimax"
            ? "speech-2.8-hd"
            : provider === "elevenlabs"
              ? "eleven_multilingual_v2"
              : "tts-1";
        cfg.agents = { defaults: { voiceModel: { fallbacks: [`${provider}/${model}`] } } };
        cfg.auth = { order: { [provider]: [provider + ":ordered"] } };
        cfg.models = {
          providers: {
            ...(endpoint === "inherited"
              ? { minimax: { baseUrl, apiKey: "literal-neighbor", models: [] } }
              : {}),
            ...(endpoint.startsWith("shared-")
              ? {
                  "minimax-portal": {
                    baseUrl: baseUrl + "/anthropic",
                    apiKey: provider + ":ordered",
                    models: [],
                  },
                }
              : {}),
            [connection]: {
              baseUrl: endpoint === "different" ? "https://other.example.test/v1" : baseUrl,
              apiKey: provider + ":bound",
              models: [],
            },
          },
        };
        if (["inherited", "shared-env", "shared-persona"].includes(endpoint)) {
          cfg.tts = { ...cfg.tts, providers: { minimax: {} } };
        }
        if (endpoint === "shared-env") {
          process.env.MINIMAX_API_HOST = baseUrl;
        }
        if (endpoint === "shared-persona") {
          cfg.tts = {
            ...cfg.tts,
            persona: "narrator",
            personas: { narrator: { providers: { minimax: { baseUrl } } } },
          };
        }
        await state.writeConfig(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [provider + ":ordered"]: apiKey("ordered-key", provider),
            [provider + ":bound"]:
              type === "token" ? { type, provider, token: key } : apiKey(key, provider),
          },
        });
        setRuntimeConfigSnapshot(cfg, cfg);
        expect(await synthesizeSpeech({ text, cfg })).toMatchObject({
          success: Boolean(expected),
        });
        expect(keys).toEqual(expected ? [expected] : []);
      },
    ),
  );

  it.each([true, false])("keeps no-auth Models separate from chosen speech (%s)", (chosen) =>
    withSpeech(
      { provider: chosen ? "elevenlabs" : "unavailable" },
      async ({ cfg, baseUrl, keys, state }) => {
        cfg.agents = {
          defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
        };
        cfg.auth = { order: { elevenlabs: ["elevenlabs:manual"] } };
        cfg.models = {
          providers: {
            elevenlabs: { baseUrl, auth: "none", apiKey: "elevenlabs:bound", models: [] },
          },
        };
        await state.writeConfig(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "elevenlabs:manual": apiKey("saved-speech-key"),
            "elevenlabs:bound": apiKey("unused-model-key"),
          },
        });
        setRuntimeConfigSnapshot(cfg, cfg);
        await expect(
          isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "elevenlabs", cfg),
        ).resolves.toBe(chosen);
        expect(await synthesizeSpeech({ text, cfg })).toMatchObject({ success: chosen });
        expect(keys).toEqual(chosen ? ["saved-speech-key"] : []);
      },
    ),
  );

  it.each(["QZ719", "A1b2C3_native_speech_fixture_D4e5F6"])(
    "fully masks recovered key %s before formatting native errors and attempts",
    (key) =>
      withSpeech(
        {
          provider: "azure-speech",
          apiProvider: "azure-speech",
          reflectedError: "Request refused " + key + "; check account access.",
        },
        async ({ cfg, keys, state }) => {
          await state.writeAuthProfiles({
            version: 1,
            profiles: { "azure-speech:manual": apiKey(key, "azure-speech") },
          });
          const result = await synthesizeSpeech({ text, cfg });
          expect(result).toMatchObject({
            success: false,
            error: expect.stringMatching(/403.*check account access/u),
          });
          expect(result.error).toContain("Request refused ***; check account access.");
          expect(JSON.stringify(result)).not.toMatch(/QZ719|A1b2C3|e5F6/u);
          expect(keys).toEqual([key]);
        },
      ),
  );

  it.each([
    { auth: "none", source: "portal", expected: undefined },
    { auth: "api-key", source: "portal", expected: "synthetic-saved-minimax" },
    { auth: "none", source: "speech-host", expected: "synthetic-saved-minimax" },
    { auth: "none", source: "speech-key", expected: "synthetic-direct-minimax" },
    { auth: "none", source: "unrelated-connection", expected: "synthetic-saved-minimax" },
  ] as const)(
    "honors $auth on a MiniMax route with $source configuration",
    ({ auth, source, expected }) =>
      withSpeech(
        { provider: "unavailable", apiProvider: "minimax" },
        async ({ cfg, baseUrl, keys, state }) => {
          cfg.agents = { defaults: { voiceModel: { fallbacks: ["minimax/speech-2.8-hd"] } } };
          cfg.tts = {
            ...cfg.tts,
            providers: {
              minimax:
                source === "speech-host" || source === "unrelated-connection"
                  ? { baseUrl }
                  : source === "speech-key"
                    ? { apiKey: "synthetic-direct-minimax" }
                    : {},
            },
          };
          cfg.models = {
            providers: {
              [source === "unrelated-connection" ? "unrelated" : "minimax-portal"]: {
                baseUrl:
                  source === "speech-host"
                    ? "https://other.example.test/anthropic"
                    : baseUrl + "/anthropic",
                auth,
                models: [],
              },
            },
          };
          await state.writeConfig(cfg);
          await state.writeAuthProfiles({
            version: 1,
            profiles: { "minimax:manual": apiKey("synthetic-saved-minimax", "minimax") },
          });
          setRuntimeConfigSnapshot(cfg, cfg);
          await expect(
            isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "minimax", cfg),
          ).resolves.toBe(Boolean(expected));
          const result = await synthesizeSpeech({ text, cfg });
          expect(result.success).toBe(Boolean(expected));
          expect(keys).toEqual(expected ? [expected] : []);
          if (expected) {
            expect(result.audioBuffer).toEqual(Buffer.alloc(2048, 1));
          } else {
            expect(result.attempts).toContainEqual(
              expect.objectContaining({
                provider: "minimax",
                outcome: "skipped",
                reasonCode: "not_configured",
              }),
            );
          }
        },
      ),
  );

  it("still requires an Azure region or endpoint after recovering a saved key", () =>
    withSpeech(
      { provider: "azure-speech", apiProvider: "azure-speech" },
      async ({ cfg, state }) => {
        cfg.tts = { provider: "azure-speech", providers: { "azure-speech": {} } };
        await state.writeConfig(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: { "azure-speech:manual": apiKey("synthetic-saved-azure", "azure-speech") },
        });
        setRuntimeConfigSnapshot(cfg, cfg);
        await expect(
          isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "azure-speech", cfg),
        ).resolves.toBe(false);
        cfg.tts.providers = { "azure-speech": { region: "eastus" } };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg, cfg);
        await expect(
          isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "azure-speech", cfg),
        ).resolves.toBe(true);
      },
    ));

  it("uses the saved key for the voice list and every kind of speech", () =>
    withSpeech({ provider: "elevenlabs" }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-saved");

      await listSpeechVoices({ provider: "elevenlabs", cfg });
      await expect(synthesizeSpeech({ text, cfg })).resolves.toMatchObject({ success: true });
      await expect(
        synthesizeTalkSpeech({ text, cfg, disableFallback: true }),
      ).resolves.toMatchObject({ success: true });
      await expect(textToSpeechTelephony({ text, cfg })).resolves.toMatchObject({ success: true });
      const stream = await streamSpeech({ text, cfg });
      expect(stream).toMatchObject({ success: true });
      await stream.release?.();

      expect(keys).toEqual(Array.from({ length: 5 }, () => "synthetic-saved"));
    }));

  it.each([
    {
      provider: "elevenlabs" as const,
      speech: "eleven_multilingual_v2",
      transcription: "scribe_v2",
    },
    { provider: "openai" as const, speech: "gpt-4o-mini-tts", transcription: "gpt-4o-transcribe" },
  ])(
    "uses a saved $provider key only for supported configured speech fallbacks",
    ({ provider, speech, transcription }) =>
      withSpeech(
        { provider: "unavailable", apiProvider: provider },
        async ({ cfg, keys, state }) => {
          await state.writeAuthProfiles({
            version: 1,
            profiles: { [provider + ":manual"]: apiKey("synthetic-saved", provider) },
          });
          for (const fallbacks of [
            [],
            [provider + "/" + transcription],
            [provider + "/" + speech],
          ]) {
            const configured = {
              ...cfg,
              agents: { ...cfg.agents, defaults: { voiceModel: { fallbacks } } },
            };
            await state.writeConfig(configured);
            setRuntimeConfigSnapshot(configured, configured);
            await expect(
              isTtsProviderConfiguredAsync(resolveTtsConfig(configured), provider, configured),
            ).resolves.toBe(fallbacks[0] === provider + "/" + speech);
            const result = await synthesizeSpeech({ text, cfg: configured });
            if (fallbacks[0] === provider + "/" + speech) {
              expect(result).toMatchObject({ success: true, provider });
              expect(result.audioBuffer).toEqual(Buffer.alloc(2048, 1));
              expect(keys).toEqual(["synthetic-saved"]);
            } else {
              expect(result.success).toBe(false);
              expect(keys).toEqual([]);
            }
          }
        },
      ),
  );

  it.each([
    { configKey: "synthetic-config", envKey: "synthetic-env", used: "synthetic-config" },
    { envKey: "synthetic-env", used: "synthetic-env" },
  ])("prefers $used over the saved key", ({ used, ...options }) =>
    withSpeech({ provider: "elevenlabs", ...options }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-saved");
      await expect(synthesizeSpeech({ text, cfg })).resolves.toMatchObject({ success: true });
      expect(keys).toEqual([used]);
    }),
  );

  it.each([
    { reason: "no provider is chosen" },
    { reason: "another provider is chosen", provider: "unavailable" },
    { reason: "only the reply names ElevenLabs", overrides: { provider: "elevenlabs" } },
  ])("leaves the saved key alone when $reason", ({ provider, overrides }) =>
    withSpeech({ provider }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-saved");
      await expect(synthesizeSpeech({ text, cfg, overrides })).resolves.toMatchObject({
        success: false,
      });
      expect(keys).toEqual([]);
    }),
  );

  it.each(["automatic", "pinned", "model-only"])(
    "keeps the configured saved-key fallback ahead of a working alternative for %s selection",
    (selection) =>
      withSpeech({ workingOpenai: true }, async ({ cfg, keys, state }) => {
        cfg.agents = {
          defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg, cfg);
        await saveKey(state, "synthetic-saved");
        const overrides =
          selection === "model-only"
            ? await resolveExplicitTtsOverridesAsync({ cfg, modelId: "eleven_multilingual_v2" })
            : selection === "pinned"
              ? { provider: "elevenlabs" }
              : undefined;
        await expect(
          synthesizeSpeech({ text, cfg, overrides, disableFallback: selection !== "automatic" }),
        ).resolves.toMatchObject({ success: true, provider: "elevenlabs" });
        expect(keys).toEqual(["synthetic-saved"]);
      }),
  );

  it.each([
    { config: "unavailable", picked: "elevenlabs", speech: true, talk: false },
    { config: "elevenlabs", picked: "unavailable", speech: false, talk: true },
  ])(
    "follows the /tts choice $picked for speech and the Talk provider $config for Talk",
    ({ config, picked, speech, talk }) =>
      withSpeech({ provider: config }, async ({ cfg, keys, state }) => {
        await saveKey(state, "synthetic-saved");
        const prefs = { tts: { provider: picked } };
        const prefsPath = state.path("tts-prefs.json");
        await writeFile(prefsPath, JSON.stringify(prefs));
        const overrides = { provider: "elevenlabs" };
        const request = { text, cfg, prefsPath, overrides, disableFallback: true };

        await expect(synthesizeSpeech(request)).resolves.toMatchObject({ success: speech });
        await expect(synthesizeTalkSpeech(request)).resolves.toMatchObject({ success: talk });
        await expect(
          isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "elevenlabs", cfg, undefined, {
            prefs,
          }),
        ).resolves.toBe(speech);
        expect(keys).toEqual(["synthetic-saved"]);
      }),
  );

  it("reports a missing key when several agents exist and none is named", () =>
    withSpeech({ provider: "elevenlabs", twoAgents: true }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-main");
      await expect(listSpeechVoices({ provider: "elevenlabs", cfg })).rejects.toThrow(
        "ElevenLabs API key missing",
      );
      await expect(
        synthesizeTalkSpeech({ text, cfg, disableFallback: true }),
      ).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining("elevenlabs: not configured"),
      });
      expect(keys).toEqual([]);
    }));

  it("uses the speaking agent's own key", () =>
    withSpeech({ provider: "elevenlabs", twoAgents: true }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-work", "work");
      const configured = (agentId: string) =>
        isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "elevenlabs", cfg, undefined, {
          prefs: {},
          agentDir: state.agentDir(agentId),
        });
      await expect(configured("work")).resolves.toBe(true);
      await expect(configured("main")).resolves.toBe(false);
      await saveKey(state, "synthetic-main");
      await synthesizeSpeech({ text, cfg, agentId: "work" });
      await synthesizeSpeech({ text, cfg, agentId: "main" });
      expect(keys).toEqual(["synthetic-work", "synthetic-main"]);
    }));

  it("never sends an OAuth sign-in as a key", () =>
    withSpeech({ provider: "elevenlabs" }, async ({ cfg, keys, state }) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "elevenlabs:oauth": {
            type: "oauth",
            provider: "elevenlabs",
            access: "synthetic-access",
            refresh: "synthetic-refresh",
            expires: Date.now() + 600_000,
          },
        },
      });
      await expect(synthesizeSpeech({ text, cfg })).resolves.toMatchObject({ success: false });
      expect(keys).toEqual([]);
    }));

  it.each([
    { saved: "only by one person for themselves", people: ["alice"] },
    { saved: "by one person and for the agent", people: ["alice"], agentKey: "synthetic-shared" },
    { saved: "only by two people for themselves", people: ["alice", "bob"] },
    {
      saved: "by two people and for the agent",
      people: ["alice", "bob"],
      agentKey: "synthetic-shared",
    },
  ])("never uses a person's own key when keys are saved $saved", ({ people, agentKey }) =>
    withSpeech({ provider: "elevenlabs" }, async ({ cfg, keys, state }) => {
      if (agentKey) {
        await saveKey(state, agentKey);
      }
      for (const person of people) {
        const profileId = ensureProfileForEmail(`${person}@example.test`).id;
        connectUserModelAccount({
          ownerProfileId: profileId,
          credential: apiKey(`synthetic-${person}`),
          assertCurrent() {},
        });
        expect(listUserModelAccounts({ profileId }).accounts).toHaveLength(1);
      }
      const voices = listSpeechVoices({ provider: "elevenlabs", cfg });
      await (agentKey
        ? expect(voices).resolves.toEqual([])
        : expect(voices).rejects.toThrow("ElevenLabs API key missing"));
      await expect(synthesizeSpeech({ text, cfg })).resolves.toMatchObject({
        success: agentKey !== undefined,
      });
      expect(keys).toEqual(agentKey ? [agentKey, agentKey] : []);
    }),
  );

  it("says that ElevenLabs refused the saved key and tries it once", () =>
    withSpeech({ provider: "elevenlabs", refuse: true }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-revoked");
      const result = await synthesizeSpeech({ text, cfg });
      expect(result).toMatchObject({
        success: false,
        error: expect.stringMatching(/saved API key.*401.*Invalid API key/),
      });
      expect(keys).toEqual(["synthetic-revoked"]);
    }));
});
