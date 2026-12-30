import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isCustomOpenAITtsBaseUrl,
  OPENAI_REALTIME_VOICES,
  REALTIME_SPEECH_MODEL,
  RETIRING_SPEECH_MODELS,
} from "./speech-models.js";

const target = `openai/${REALTIME_SPEECH_MODEL}`;

function retiring(value: unknown) {
  return typeof value === "string" && RETIRING_SPEECH_MODELS.has(value.trim());
}

function retiringRef(value: string) {
  return value.trim().startsWith("openai/") && retiring(value.trim().slice("openai/".length));
}

function incompatible(settings: Record<string, unknown>) {
  if (
    [settings.extraBody, settings.extra_body].some(
      (value) => Object.keys(asOptionalRecord(value) ?? {}).length > 0,
    )
  ) {
    return "Remove extraBody or extra_body after reviewing the Speech API options.";
  }
  for (const key of ["speakerVoice", "speakerVoiceId", "voice", "voiceId", "voiceName"]) {
    const voice = normalizeOptionalString(settings[key])?.toLowerCase();
    if (voice && !OPENAI_REALTIME_VOICES.some((name) => name === voice)) {
      return "Choose a supported Realtime voice such as marin or cedar.";
    }
  }
  return undefined;
}

export function usesHostedRealtimeSpeech(cfg: OpenClawConfig) {
  const planned = migrateOpenAISpeech(cfg).config;
  const base = planned.tts?.providers?.openai;
  const talk = planned.talk?.providers?.openai;
  const refs = planned.agents?.defaults?.voiceModel;
  const main = typeof refs === "string" ? refs : refs?.primary;
  const selected =
    base?.model === REALTIME_SPEECH_MODEL ||
    main === target ||
    (typeof refs === "object" && refs.fallbacks?.includes(target));
  return (
    (selected && !isCustomOpenAITtsBaseUrl(normalizeOptionalString(base?.baseUrl))) ||
    (talk?.modelId === REALTIME_SPEECH_MODEL &&
      !isCustomOpenAITtsBaseUrl(normalizeOptionalString(talk.baseUrl ?? base?.baseUrl)))
  );
}

export function migrateOpenAISpeech(cfg: OpenClawConfig): {
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
} {
  const base = cfg.tts?.providers?.openai;
  const talk = cfg.talk?.providers?.openai;
  const refs = cfg.agents?.defaults?.voiceModel;
  const primary = typeof refs === "string" ? refs : refs?.primary;
  const fallbacks = typeof refs === "object" ? refs.fallbacks : undefined;
  const replaceRefs = (primary && retiringRef(primary)) || fallbacks?.some(retiringRef);
  const replaceBase =
    retiring(base?.model) ||
    (!base?.model && !base?.modelId && !refs && cfg.tts?.provider === "openai");
  const replaceTalk = retiring(talk?.modelId);
  const unchanged = { config: cfg, changes: [] as string[] };
  if (!replaceBase && !replaceTalk && !replaceRefs) {
    return unchanged;
  }
  if (
    isCustomOpenAITtsBaseUrl(normalizeOptionalString(base?.baseUrl)) ||
    isCustomOpenAITtsBaseUrl(
      normalizeOptionalString(cfg.env?.vars?.OPENAI_TTS_BASE_URL ?? cfg.env?.OPENAI_TTS_BASE_URL),
    ) ||
    (talk && isCustomOpenAITtsBaseUrl(normalizeOptionalString(talk.baseUrl ?? base?.baseUrl)))
  ) {
    return unchanged;
  }
  const review = (reason: string) => ({
    ...unchanged,
    warnings: [
      `OpenAI Speech API models retire on 2027-01-06. No speech settings changed. ${reason} Then run openclaw doctor --fix.`,
    ],
  });
  const issue = incompatible(base ?? {}) ?? (talk && incompatible(talk));
  if (issue) {
    return review(issue);
  }
  for (const persona of Object.values(cfg.tts?.personas ?? {})) {
    const settings = persona.providers?.openai;
    if (
      settings &&
      (incompatible(settings) || settings.baseUrl || settings.model || settings.modelId)
    ) {
      return review("Review the OpenAI model, endpoint and voice overrides under tts.personas.");
    }
  }
  const paths: string[] = [];
  const config = { ...cfg };
  if (replaceBase) {
    paths.push("tts.providers.openai.model");
    config.tts = {
      ...cfg.tts,
      providers: { ...cfg.tts?.providers, openai: { ...base, model: REALTIME_SPEECH_MODEL } },
    };
  }
  if (replaceTalk) {
    paths.push("talk.providers.openai.modelId");
    config.talk = {
      ...cfg.talk,
      providers: { ...cfg.talk?.providers, openai: { ...talk, modelId: REALTIME_SPEECH_MODEL } },
    };
  }
  if (replaceRefs && refs) {
    paths.push("agents.defaults.voiceModel");
    const rewrite = (value: string) => (retiringRef(value) ? target : value);
    const nextPrimary = primary && rewrite(primary);
    const nextFallbacks = fallbacks
      ?.map(rewrite)
      .filter(
        (ref, index, all) =>
          ref !== target || (nextPrimary !== target && index === all.indexOf(target)),
      );
    const voiceModel =
      typeof refs === "string"
        ? target
        : {
            ...refs,
            ...(nextPrimary && { primary: nextPrimary }),
            ...(nextFallbacks && { fallbacks: nextFallbacks }),
          };
    config.agents = { ...cfg.agents, defaults: { ...cfg.agents?.defaults, voiceModel } };
  }
  return {
    config,
    changes: [
      `Migrate ${paths.join(", ")} to ${REALTIME_SPEECH_MODEL} before 2027-01-06. Realtime billing and narration may differ.`,
    ],
  };
}
