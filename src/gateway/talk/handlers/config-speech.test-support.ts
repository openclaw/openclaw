import { expect, it, type Mock } from "vitest";
import type { OpenClawConfig } from "../../../config/config.js";
import {
  normalizeResolvedSecretInputString,
  type SecretInput,
} from "../../../config/types.secrets.js";
import { expectRecordFields, expectRespondOk } from "./responses.test-support.js";

export function defineSpeechConfigProjectionTests({
  setSourceConfig,
  setProvider,
  readConfig,
}: {
  setSourceConfig: (config: OpenClawConfig) => void;
  setProvider: (provider: Record<string, unknown>) => void;
  readConfig: (config: OpenClawConfig) => Promise<Mock>;
}) {
  it("passes the runtime voice model and resolved TTS secrets to provider resolvers", async () => {
    const configWithTts = (apiKey: SecretInput, timeoutMs: number): OpenClawConfig => ({
      talk: {
        provider: "acme",
        providers: {
          acme: {
            speakerVoice: "talk-speaker",
            speakerVoiceId: "talk-speaker-id",
            voice: "explicit-talk-voice",
            voiceId: "explicit-talk-voice-id",
          },
        },
      },
      tts: { provider: "acme", timeoutMs, providers: { acme: { apiKey } } },
    });
    const sourceConfig = configWithTts(
      { source: "env", provider: "default", id: "ACME_SPEECH_API_KEY" },
      12_345,
    );
    const runtimeConfig = configWithTts("env-acme-key", 54_321);
    runtimeConfig.agents = { defaults: { voiceModel: "acme/saved-model" } };

    setSourceConfig(sourceConfig);
    setProvider({
      id: "acme",
      label: "Acme Strict Speech",
      models: ["saved-model"],
      resolveTalkConfig: ({
        baseTtsConfig,
        talkProviderConfig,
        timeoutMs,
      }: {
        baseTtsConfig: Record<string, unknown>;
        talkProviderConfig: Record<string, unknown>;
        timeoutMs: number;
      }) => {
        const providers = (baseTtsConfig.providers ?? {}) as Record<string, unknown>;
        const providerConfig = (providers.acme ?? {}) as Record<string, unknown>;
        const apiKey = normalizeResolvedSecretInputString({
          value: providerConfig.apiKey,
          path: "tts.providers.acme.apiKey",
        });
        expect(apiKey).toBe("env-acme-key");
        expect(timeoutMs).toBe(54_321);
        expectRecordFields(talkProviderConfig, {
          speakerVoice: "talk-speaker",
          voice: "explicit-talk-voice",
          voiceName: "talk-speaker",
          speakerVoiceId: "talk-speaker-id",
          voiceId: "explicit-talk-voice-id",
        });
        return {
          ...talkProviderConfig,
          modelId: providerConfig.modelId,
          ...(apiKey === undefined ? {} : { apiKey }),
        };
      },
    });

    const respond = await readConfig(runtimeConfig);

    const response = expectRespondOk(respond) as { config?: { talk?: Record<string, unknown> } };
    const talkConfig = response.config?.talk;
    expectRecordFields(talkConfig, { provider: "acme" });
    const resolved = talkConfig?.resolved as Record<string, unknown> | undefined;
    expectRecordFields(resolved, { provider: "acme" });
    expectRecordFields(resolved?.config, {
      apiKey: "__OPENCLAW_REDACTED__",
      modelId: "saved-model",
    });
  });

  it.each([
    ["saved", {}, {}, "saved-model"],
    ["TTS pin", { model: "tts-model" }, {}, "tts-model"],
    ["Talk pin", { model: "tts-model" }, { modelId: "talk-model" }, "talk-model"],
    ["Talk model alias", { modelId: "tts-model" }, { model: "talk-model" }, "talk-model"],
  ] as const)(
    "reports the %s model without a Talk config hook",
    async (_source, ttsModel, talkModel, expected) => {
      const voices = {
        speakerVoice: "saved-voice",
        voice: "explicit-voice",
        speakerVoiceId: "saved-voice-id",
        voiceId: "explicit-voice-id",
      };
      const config = {
        agents: { defaults: { voiceModel: "acme/saved-model" } },
        tts: { providers: { acme: ttsModel } },
        talk: { provider: "acme", providers: { acme: { ...voices, ...talkModel } } },
      };
      setSourceConfig(config);
      setProvider({ id: "acme", models: ["saved-model"] });
      const respond = await readConfig(config);
      const response = expectRespondOk(respond) as {
        config: { talk: { resolved: { config: Record<string, unknown> } } };
      };
      const resolved = response.config.talk.resolved.config;
      expect(resolved).toMatchObject(voices);
      expect(resolved.model ?? resolved.modelId).toBe(expected);
    },
  );
}
