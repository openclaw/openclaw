import {
  applyAgentDefaultModelPrimary,
  ensureModelAllowlistEntry,
  resolveAgentModelPrimaryValue,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/provider-onboard";
import { isCustomOpenAITtsBaseUrl, REALTIME_SPEECH_MODEL } from "./speech-models.js";

export const OPENAI_DEFAULT_MODEL = "openai/gpt-6-astra";
export const OPENAI_CODEX_DEFAULT_MODEL = "openai/gpt-6-astra";
export const OPENAI_DEFAULT_IMAGE_MODEL = "gpt-image-2";
export const OPENAI_DEFAULT_TTS_MODEL = REALTIME_SPEECH_MODEL;
export const OPENAI_DEFAULT_TTS_VOICE = "alloy";
export const OPENAI_DEFAULT_AUDIO_TRANSCRIPTION_MODEL = "gpt-transcribe";
export const OPENAI_DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";

export function applyOpenAIProviderConfig(cfg: OpenClawConfig): OpenClawConfig {
  const configuredModel = cfg.agents?.defaults?.model;
  const configuredRefs = [
    resolveAgentModelPrimaryValue(configuredModel),
    ...(typeof configuredModel === "object" ? (configuredModel.fallbacks ?? []) : []),
  ].filter((ref): ref is string => ref !== undefined && ref.trim().length > 0);
  const withConfiguredRefs = configuredRefs.reduce(
    (next, modelRef) => ensureModelAllowlistEntry({ cfg: next, modelRef }),
    cfg,
  );
  const models = { ...withConfiguredRefs.agents?.defaults?.models };
  const gptAliasClaimed = Object.entries(models).some(
    ([modelRef, model]) =>
      modelRef !== OPENAI_DEFAULT_MODEL && model?.alias?.trim().toLowerCase() === "gpt",
  );
  models[OPENAI_DEFAULT_MODEL] = {
    ...models[OPENAI_DEFAULT_MODEL],
    ...(models[OPENAI_DEFAULT_MODEL]?.alias === undefined && !gptAliasClaimed
      ? { alias: "GPT" }
      : {}),
  };

  return {
    ...withConfiguredRefs,
    agents: {
      ...withConfiguredRefs.agents,
      defaults: {
        ...withConfiguredRefs.agents?.defaults,
        models,
      },
    },
  };
}

export function applyOpenAIConfig(cfg: OpenClawConfig): OpenClawConfig {
  const next = applyOpenAIProviderConfig(cfg);
  if (resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model) !== undefined) {
    return next;
  }
  const initial = applyAgentDefaultModelPrimary(next, OPENAI_DEFAULT_MODEL);
  if (
    cfg.meta?.lastTouchedVersion ||
    cfg.wizard?.lastRunAt ||
    cfg.tts ||
    cfg.talk ||
    cfg.agents?.defaults?.voiceModel ||
    isCustomOpenAITtsBaseUrl(cfg.env?.vars?.OPENAI_TTS_BASE_URL) ||
    (typeof cfg.env?.OPENAI_TTS_BASE_URL === "string" &&
      isCustomOpenAITtsBaseUrl(cfg.env.OPENAI_TTS_BASE_URL)) ||
    isCustomOpenAITtsBaseUrl()
  ) {
    return initial;
  }
  return { ...initial, tts: { providers: { openai: { model: OPENAI_DEFAULT_TTS_MODEL } } } };
}
