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
import { resolveExplicitTtsOverrides, resolveExplicitTtsOverridesAsync } from "./tts-request.js";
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
    workingOpenai?: boolean;
  },
  run: (context: {
    cfg: OpenClawConfig;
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
          keys.push(request.headers["xi-api-key"]);
          if (options.refuse) {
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
            plugins: { allow: options.workingOpenai ? ["elevenlabs", "openai"] : ["elevenlabs"] },
            tts: {
              ...(options.provider ? { provider: options.provider } : {}),
              providers: {
                ...(options.workingOpenai
                  ? { openai: { baseUrl, apiKey: "synthetic-openai" } }
                  : {}),
                elevenlabs: {
                  baseUrl,
                  ...(options.configKey ? { apiKey: options.configKey } : {}),
                },
              },
            },
          };
          await state.writeConfig(cfg);
          setRuntimeConfigSnapshot(cfg, cfg);
          await run({ cfg, keys, state });
        },
      );
    },
  );
}

describe("speech with a saved ElevenLabs key", () => {
  afterEach(clearRuntimeConfigSnapshot);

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

  it("uses a saved key for configured speech fallbacks, not automatic or transcription candidates", () =>
    withSpeech({ provider: "unavailable" }, async ({ cfg, keys, state }) => {
      await saveKey(state, "synthetic-saved");
      for (const fallbacks of [
        [],
        ["elevenlabs/scribe_v2"],
        ["elevenlabs/eleven_multilingual_v2"],
      ]) {
        const configured = {
          ...cfg,
          agents: { ...cfg.agents, defaults: { voiceModel: { fallbacks } } },
        };
        await state.writeConfig(configured);
        setRuntimeConfigSnapshot(configured, configured);
        const result = await synthesizeSpeech({ text, cfg: configured });
        if (fallbacks[0] === "elevenlabs/eleven_multilingual_v2") {
          expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
          expect(result.audioBuffer).toEqual(Buffer.alloc(2048, 1));
          expect(keys).toEqual(["synthetic-saved"]);
        } else {
          expect(result.success).toBe(false);
          expect(keys).toEqual([]);
        }
      }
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
    { reason: "no provider is chosen", success: false },
    { reason: "another provider is chosen", provider: "unavailable", success: false },
    {
      reason: "only the reply names ElevenLabs",
      overrides: { provider: "elevenlabs" },
      success: false,
    },
    { reason: "a configured fallback is pinned", fallback: true, pinned: true, success: true },
    {
      reason: "a reply selects a configured fallback",
      fallback: true,
      overrides: { provider: "elevenlabs" },
      success: true,
    },
    {
      reason: "a model-only override has a working alternative provider",
      fallback: true,
      pinned: true,
      modelId: "eleven_multilingual_v2",
      success: true,
    },
    {
      reason: "a voice-only override has a working alternative provider",
      fallback: true,
      pinned: true,
      voiceId: "pMsXgVXv3BLzUgSXRplE",
      success: true,
    },
    { reason: "only the request pins ElevenLabs", pinned: true, success: false },
    {
      reason: "another provider is chosen before a pinned fallback",
      provider: "unavailable",
      fallback: true,
      pinned: true,
      success: false,
    },
  ])(
    "preserves saved-key eligibility when $reason",
    ({ provider, overrides, fallback, pinned, modelId, voiceId, success }) =>
      withSpeech(
        { provider, workingOpenai: Boolean(modelId || voiceId) },
        async ({ cfg, keys, state }) => {
          await saveKey(state, "synthetic-saved");
          if (fallback) {
            cfg.agents = {
              ...cfg.agents,
              defaults: { voiceModel: { fallbacks: ["elevenlabs/eleven_multilingual_v2"] } },
            };
            await state.writeConfig(cfg);
            setRuntimeConfigSnapshot(cfg, cfg);
          }
          if (modelId || voiceId) {
            expect(resolveExplicitTtsOverrides({ cfg, modelId, voiceId })).toMatchObject({
              provider: "elevenlabs",
            });
            await expect(
              isTtsProviderConfiguredAsync(resolveTtsConfig(cfg), "elevenlabs", cfg, undefined, {
                prefs: {},
              }),
            ).resolves.toBe(true);
          }
          await expect(
            synthesizeSpeech({
              text,
              cfg,
              overrides:
                modelId || voiceId
                  ? await resolveExplicitTtsOverridesAsync({ cfg, modelId, voiceId })
                  : pinned
                    ? { provider: "elevenlabs" }
                    : overrides,
              disableFallback: pinned,
            }),
          ).resolves.toMatchObject({
            success,
            ...(modelId || voiceId ? { provider: "elevenlabs" } : {}),
          });
          expect(keys).toEqual(success ? ["synthetic-saved"] : []);
        },
      ),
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
