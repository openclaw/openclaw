import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENAI_SPEECH_DEFAULTS } from "./model-profiles/speech.generated.js";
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

type Settings = Record<string, unknown>;
const voiceKeys = ["speakerVoice", "speakerVoiceId", "voice", "voiceId", "voiceName"];
const legacyVoices = new Set(["fable", "juniper", "nova", "onyx"]);

function hasExtraBody(settings: Settings) {
  return [settings.extraBody, settings.extra_body].some(
    (value) => Object.keys(asOptionalRecord(value) ?? {}).length > 0,
  );
}

function migrateVoices(settings: Settings, path: string, changes: string[]) {
  for (const key of voiceKeys) {
    const voice = normalizeOptionalString(settings[key])?.toLowerCase();
    if (!voice || OPENAI_REALTIME_VOICES.some((name) => name === voice)) {
      continue;
    }
    if (!legacyVoices.has(voice)) {
      return `Choose a supported Realtime voice such as marin or cedar for ${path}.${key}.`;
    }
    settings[key] = OPENAI_SPEECH_DEFAULTS.voice;
    changes.push(
      `${path}.${key}: ${voice} → ${OPENAI_SPEECH_DEFAULTS.voice}. Realtime Mini does not support ${voice}. You can choose another supported voice in speech settings.`,
    );
  }
  return undefined;
}

function openAISettings(tts: Settings | undefined) {
  return asOptionalRecord(asOptionalRecord(tts?.providers)?.openai) ?? asOptionalRecord(tts?.openai);
}

function scopedSettings(cfg: OpenClawConfig) {
  const scopes: { settings: Settings; path: string }[] = [];
  function add(value: unknown, path: string) {
    const tts = asOptionalRecord(value);
    const settings = openAISettings(tts);
    if (settings) {
      scopes.push({ settings, path: path + ".providers.openai" });
    }
    for (const persona of Object.values(asOptionalRecord(tts?.personas) ?? {})) {
      add(persona, path + ".personas.*");
    }
  }
  for (const persona of Object.values(cfg.tts?.personas ?? {})) {
    add(persona, "tts.personas.*");
  }
  for (const agent of Object.values(cfg.agents?.entries ?? {})) {
    add(agent.tts, "agents.entries.*.tts");
  }
  for (const value of Object.values(cfg.channels ?? {})) {
    const channel = asOptionalRecord(value);
    add(channel?.tts, "channels.*.tts");
    add(asOptionalRecord(channel?.voice)?.tts, "channels.*.voice.tts");
    for (const account of Object.values(asOptionalRecord(channel?.accounts) ?? {})) {
      const entry = asOptionalRecord(account);
      add(entry?.tts, "channels.*.accounts.*.tts");
      add(asOptionalRecord(entry?.voice)?.tts, "channels.*.accounts.*.voice.tts");
    }
  }
  const calls = asOptionalRecord(cfg.plugins?.entries?.["voice-call"]?.config);
  const callPath = "plugins.entries.voice-call.config";
  add(calls?.tts, callPath + ".tts");
  for (const route of Object.values(asOptionalRecord(calls?.numbers) ?? {})) {
    add(asOptionalRecord(route)?.tts, callPath + ".numbers.*.tts");
  }
  return scopes;
}

function speechRoutes(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const base = cfg.tts?.providers?.openai;
  const talk = cfg.talk?.providers?.openai;
  const url =
    normalizeOptionalString(base?.baseUrl) ??
    normalizeOptionalString(env.OPENAI_TTS_BASE_URL) ??
    normalizeOptionalString(cfg.env?.vars?.OPENAI_TTS_BASE_URL ?? cfg.env?.OPENAI_TTS_BASE_URL);
  return {
    hosted: !isCustomOpenAITtsBaseUrl(url),
    hostedTalk: !isCustomOpenAITtsBaseUrl(normalizeOptionalString(talk?.baseUrl) ?? url),
  };
}

function effectiveTalkModel(cfg: OpenClawConfig) {
  const talk = cfg.talk?.providers?.openai;
  const base = cfg.tts?.providers?.openai;
  const refs = cfg.agents?.defaults?.voiceModel;
  const candidates =
    typeof refs === "string" ? [refs] : [refs?.primary, ...(refs?.fallbacks ?? [])];
  const saved = candidates.find((ref) => ref?.trim().startsWith("openai/"));
  return (
    normalizeOptionalString(talk?.modelId) ??
    normalizeOptionalString(base?.model) ??
    normalizeOptionalString(base?.modelId) ??
    saved?.trim().slice("openai/".length)
  );
}

export function requiredSpeechEncoders(cfg: OpenClawConfig, env = process.env) {
  const required = new Set<string>();
  function add(settings: Settings) {
    const format = normalizeOptionalString(settings.responseFormat)?.toLowerCase();
    if (!format || format === "opus") {
      required.add("libopus");
    }
    if (!format || format === "mp3") {
      required.add("libmp3lame");
    }
    if (format === "wav" && typeof settings.speed === "number" && settings.speed !== 1) {
      required.add("pcm_s16le");
    }
  }
  const { hosted, hostedTalk } = speechRoutes(cfg, env);
  const base = cfg.tts?.providers?.openai;
  const talk = cfg.talk?.providers?.openai;
  const refs = cfg.agents?.defaults?.voiceModel;
  const selected =
    typeof refs === "string"
      ? refs === target
      : refs?.primary === target || refs?.fallbacks?.includes(target);
  const model = normalizeOptionalString(base?.model) ?? normalizeOptionalString(base?.modelId);
  if (hosted && (model === REALTIME_SPEECH_MODEL || selected)) {
    add(base ?? {});
    for (const { settings } of scopedSettings(cfg)) {
      add({ ...base, ...settings });
    }
  }
  if (hostedTalk && talk && effectiveTalkModel(cfg) === REALTIME_SPEECH_MODEL) {
    const talkSettings = { ...base, ...talk };
    add(talkSettings);
    for (const persona of Object.values(cfg.tts?.personas ?? {})) {
      const settings = openAISettings(asOptionalRecord(persona));
      if (settings) {
        add({ ...talkSettings, ...settings });
      }
    }
  }
  return [...required];
}

export function migrateOpenAISpeech(
  cfg: OpenClawConfig,
  env = process.env,
): {
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
} {
  const { hosted, hostedTalk } = speechRoutes(cfg, env);
  const base = cfg.tts?.providers?.openai;
  const talk = cfg.talk?.providers?.openai;
  const refs = cfg.agents?.defaults?.voiceModel;
  const primary = typeof refs === "string" ? refs : refs?.primary;
  const fallbacks = typeof refs === "object" ? refs.fallbacks : undefined;
  const replaceRefs = hosted && ((primary && retiringRef(primary)) || fallbacks?.some(retiringRef));
  const auto = cfg.tts?.auto ? cfg.tts.auto !== "off" : cfg.tts?.enabled;
  const credentials =
    base?.apiKey || env.OPENAI_API_KEY || cfg.env?.vars?.OPENAI_API_KEY || cfg.env?.OPENAI_API_KEY;
  const autoOpenAI = !cfg.tts?.provider && auto && credentials;
  const baseModel = normalizeOptionalString(base?.model) ?? normalizeOptionalString(base?.modelId);
  const replaceBase =
    hosted &&
    (retiring(baseModel) ||
      (!baseModel && !refs && (cfg.tts?.provider === "openai" || autoOpenAI)));
  const shared = replaceBase || replaceRefs;
  const talkModel = effectiveTalkModel(cfg);
  const inheritsMigration =
    !normalizeOptionalString(talk?.modelId) &&
    (replaceBase || (replaceRefs && retiring(talkModel)));
  const talkProvider =
    normalizeOptionalString(cfg.talk?.provider) ??
    (talk && Object.keys(cfg.talk?.providers ?? {}).length === 1 ? "openai" : undefined);
  const replaceTalk =
    hostedTalk &&
    (retiring(talk?.modelId) ||
      (!inheritsMigration &&
        talkProvider === "openai" &&
        retiring(talkModel ?? "gpt-4o-mini-tts")));
  const unchanged = { config: cfg, changes: [] as string[] };
  if (!shared && !replaceTalk) {
    if (hosted && !baseModel && !refs && (credentials || base)) {
      return {
        ...unchanged,
        warnings: [
          `If saved /tts preferences select OpenAI, the default speech model retires on 2027-01-06. Set tts.providers.openai.model to ${REALTIME_SPEECH_MODEL} and check audio encoders with openclaw doctor. No speech settings changed.`,
        ],
      };
    }
    return unchanged;
  }
  const review = (reason: string) => ({
    ...unchanged,
    warnings: [
      `OpenAI Speech API models retire on 2027-01-06. No speech settings changed. ${reason} Then run openclaw doctor --fix.`,
    ],
  });
  if (hasExtraBody(base ?? {})) {
    return review("Review and remove Speech API options in extraBody or extra_body.");
  }
  const config = structuredClone(cfg);
  const paths: string[] = [];
  const notices: string[] = [];
  if (shared) {
    const issue = migrateVoices(
      config.tts?.providers?.openai ?? {},
      "tts.providers.openai",
      notices,
    );
    if (issue) {
      return review(issue);
    }
    if (
      talk &&
      !hostedTalk &&
      (inheritsMigration || (!talk.voiceId && notices.length))
    ) {
      return review(
        "Set an independent modelId and voiceId for the custom Talk endpoint before changing inherited OpenAI settings.",
      );
    }
    for (const { settings, path } of scopedSettings(config)) {
      const url = normalizeOptionalString(settings.baseUrl);
      if (
        (url && isCustomOpenAITtsBaseUrl(url)) ||
        [settings.model, settings.modelId].some(
          (value) => value && value !== REALTIME_SPEECH_MODEL && !retiring(value),
        ) ||
        hasExtraBody(settings)
      ) {
        return review(
          `Review the model, endpoint or extraBody override in ${path} before changing inherited speech settings.`,
        );
      }
      for (const key of ["model", "modelId"]) {
        if (retiring(settings[key])) {
          settings[key] = REALTIME_SPEECH_MODEL;
          paths.push(path + "." + key);
        }
      }
      const problem = migrateVoices(settings, path, notices);
      if (problem) {
        return review(problem);
      }
    }
  }
  if (replaceBase) {
    const key =
      !normalizeOptionalString(base?.model) && retiring(base?.modelId) ? "modelId" : "model";
    paths.push("tts.providers.openai." + key);
    config.tts ??= {};
    config.tts.providers ??= {};
    config.tts.providers.openai ??= {};
    config.tts.providers.openai[key] = REALTIME_SPEECH_MODEL;
  }
  if (replaceTalk || (hostedTalk && talk && inheritsMigration)) {
    config.talk ??= {};
    config.talk.providers ??= {};
    const settings = (config.talk.providers.openai ??= {});
    if (hasExtraBody(settings)) {
      return review("Review and remove Talk extraBody or extra_body settings.");
    }
    if (!settings.voiceId && !shared) {
      const inherited = voiceKeys.map((key) => normalizeOptionalString(base?.[key])).find(Boolean);
      if (inherited && !OPENAI_REALTIME_VOICES.some((name) => name === inherited.toLowerCase())) {
        settings.voiceId = inherited;
      }
    }
    const issue = migrateVoices(settings, "talk.providers.openai", notices);
    if (issue) {
      return review(issue);
    }
    if (replaceTalk) {
      paths.push("talk.providers.openai.modelId");
      settings.modelId = REALTIME_SPEECH_MODEL;
    }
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
    config.agents = { ...config.agents, defaults: { ...config.agents?.defaults, voiceModel } };
  }
  return {
    config,
    changes: [
      `Migrate ${paths.join(", ")} to ${REALTIME_SPEECH_MODEL} before 2027-01-06. Realtime billing, narration and latency may differ.`,
      ...notices,
    ],
  };
}
