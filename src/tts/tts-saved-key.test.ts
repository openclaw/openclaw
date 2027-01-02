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
import { getSpeechProvider } from "./provider-registry.js";
import { listSpeechVoices } from "./tts-payload.js";
import { isTtsProviderConfiguredAsync } from "./tts-provider-resolution.js";
import { resolveTtsConfig } from "./tts-settings.js";
import { streamSpeech } from "./tts-streaming.js";
import { synthesizeSpeech, synthesizeTalkSpeech } from "./tts-synthesis.js";
import { textToSpeechTelephony } from "./tts-telephony.js";

const text = "Hello there.";
const apiKey = (key: string) => ({ type: "api_key" as const, provider: "elevenlabs", key });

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
    twoAgents?: boolean;
    apiProvider?: "elevenlabs" | "openai" | "xiaomi";
    reflectedError?: string;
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
        ELEVENLABS_API_KEY: options.envKey,
        XI_API_KEY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    },
    async (state) => {
      const keys: unknown[] = [];
      await withServer(
        (request, response) => {
          keys.push(
            request.headers["xi-api-key"] ??
              request.headers["api-key"] ??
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
          } else {
            response.writeHead(200, { "content-type": "audio/mpeg" });
            response.end(Buffer.alloc(2048, 1));
          }
        },
        async (baseUrl) => {
          const cfg: OpenClawConfig = {
            agents: { entries: { main: {}, ...(options.twoAgents ? { work: {} } : {}) } },
            plugins: { allow: [options.apiProvider ?? "elevenlabs"] },
            tts: {
              ...(options.provider ? { provider: options.provider } : {}),
              providers: {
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

describe("speech with a saved ElevenLabs key", () => {
  afterEach(clearRuntimeConfigSnapshot);

  it.each([
    ["elevenlabs", "https://api.elevenlabs.io"],
    ["openai", "https://api.openai.com/v1"],
    ["xiaomi", "https://api.xiaomimimo.com/v1"],
    ["vydra", "https://www.vydra.ai/api/v1"],
  ])(
    "%s recovers only its bound Models API-key account when auth order excludes it",
    async (id, baseUrl) => {
      await withOpenClawTestState(
        {
          env: {
            ELEVENLABS_API_KEY: undefined,
            XI_API_KEY: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
            OPENAI_TTS_BASE_URL: undefined,
            XIAOMI_BASE_URL: undefined,
            VYDRA_BASE_URL: undefined,
          },
        },
        async (state) => {
          const cfg: OpenClawConfig = {
            agents: { entries: { main: {} } },
            plugins: { allow: [id] },
            auth: { order: { [id]: [id + ":other"] } },
            models: {
              providers: { [id]: { baseUrl, models: [], apiKey: id + ":speech" } },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          const profiles = {
            [id + ":speech"]: { type: "api_key" as const, provider: id, key: "speech-key" },
            [id + ":other"]: { type: "api_key" as const, provider: id, key: "other-key" },
            [id + ":token"]: { type: "token" as const, provider: id, token: "model-token" },
            "foreign:api": { type: "api_key" as const, provider: "foreign", key: "foreign-key" },
          };
          await state.writeAuthProfiles({ version: 1, profiles });
          const provider = getSpeechProvider(id, cfg);
          expect(provider).toBeDefined();
          const ctx = {
            cfg,
            agentDir: state.agentDir("main"),
            providerConfig: {},
            timeoutMs: 1000,
            selectedExplicitly: false,
          };
          expect(await provider?.resolveSavedApiKey?.(ctx)).toBe("speech-key");
          const connection = cfg.models!.providers![id]!;
          for (const modelBaseUrl of ["https://models.example.test/v1", baseUrl + "/proxy"]) {
            connection.baseUrl = modelBaseUrl;
            expect(
              await provider?.resolveSavedApiKey?.({ ...ctx, providerConfig: { baseUrl } }),
            ).toBeUndefined();
          }
          connection.baseUrl = baseUrl + "/";
          expect(await provider?.resolveSavedApiKey?.(ctx)).toBe("speech-key");
          connection.baseUrl = baseUrl;
          for (const binding of [id + ":token", "foreign:api", "missing:profile", undefined]) {
            connection.apiKey = binding;
            expect(await provider?.resolveSavedApiKey?.(ctx), binding).toBeUndefined();
          }
          connection.apiKey = id + ":speech";
          connection.auth = "none";
          expect(await provider?.resolveSavedApiKey?.(ctx)).toBeUndefined();
          delete connection.auth;
          expect(
            await provider?.resolveSavedApiKey?.({
              ...ctx,
              providerConfig: { baseUrl: "https://other.example.test/v1" },
            }),
          ).toBeUndefined();
        },
      );
    },
  );

  it("recovers an inherited speech key despite unrelated legacy credentials", () =>
    withOpenClawTestState({}, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {}, work: {} } },
        plugins: { allow: ["openai"] },
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              models: [],
              apiKey: "openai:speech",
            },
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      await state.writeAuthProfiles({
        version: 1,
        profiles: { "openai:speech": { type: "api_key", provider: "openai", key: "speech-key" } },
      });
      await state.writeAuthProfiles({ version: 1, profiles: {} }, "work");
      await state.writeJson("agents/work/agent/auth-profiles.json", {
        version: 1,
        profiles: {
          "unrelated:legacy": { type: "api_key", provider: "unrelated", key: "legacy-key" },
        },
      });
      const provider = getSpeechProvider("openai", cfg);
      expect(
        await provider?.resolveSavedApiKey?.({
          cfg,
          agentDir: state.agentDir("work"),
          providerConfig: {},
          timeoutMs: 1000,
          selectedExplicitly: true,
        }),
      ).toBe("speech-key");
    }));

  it("keeps a working chosen speech key independent of a Models token binding", () =>
    withSpeech({ provider: "elevenlabs" }, async ({ cfg, baseUrl, keys, state }) => {
      cfg.models = {
        providers: {
          elevenlabs: {
            baseUrl,
            apiKey: "elevenlabs:token",
            models: [],
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "elevenlabs:token": { type: "token", provider: "elevenlabs", token: "models-token" },
          "elevenlabs:manual": apiKey("speech-key"),
        },
      });
      await expect(synthesizeSpeech({ text, cfg })).resolves.toMatchObject({ success: true });
      expect(keys).toEqual(["speech-key"]);
    }));

  it.each(["elevenlabs", "openai", "xiaomi"] as const)(
    "%s masks the supplied speech key before formatting a native error",
    (provider) => {
      const key = "A1b2C3_native_speech_fixture_D4e5F6";
      return withSpeech(
        {
          provider,
          apiProvider: provider,
          configKey: key,
          reflectedError: "Request refused " + key + "; check account access.",
        },
        async ({ cfg, keys }) => {
          const result = await synthesizeSpeech({ text, cfg });
          expect(result.success).toBe(false);
          expect(result.error).toContain("403");
          expect(result.error).toContain("Request refused ***; check account access.");
          expect(result.error).not.toContain(key.slice(0, 6));
          expect(result.error).not.toContain(key.slice(-4));
          expect(keys).toEqual([key]);
        },
      );
    },
  );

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
