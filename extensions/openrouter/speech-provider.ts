import {
  createOpenAiCompatibleSpeechProvider,
  type SpeechProviderPlugin,
} from "openclaw/plugin-sdk/speech-provider";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENROUTER_SPEECH_DEFAULTS } from "./model-profiles/speech.generated.js";
import { OPENROUTER_BASE_URL } from "./provider-defaults.js";

const DEFAULT_OPENROUTER_TTS_MODEL = "hexgrad/kokoro-82m";
const OPENROUTER_TTS_MODELS = [
  DEFAULT_OPENROUTER_TTS_MODEL,
  "elevenlabs/eleven-turbo-v2",
  "google/gemini-3.1-flash-tts-preview",
  "mistralai/voxtral-mini-tts-2603",
] as const;
const OPENROUTER_TTS_RESPONSE_FORMATS = ["mp3", "pcm"] as const;

export function buildOpenRouterSpeechProvider(): SpeechProviderPlugin {
  const defaultVoice = OPENROUTER_SPEECH_DEFAULTS.voice;
  return createOpenAiCompatibleSpeechProvider({
    id: "openrouter",
    resolveSavedApiKey: async ({ cfg, agentDir }) => {
      const { resolveProviderAuthProfileApiKey } =
        await import("openclaw/plugin-sdk/provider-auth");
      return resolveProviderAuthProfileApiKey({
        provider: "openrouter",
        cfg,
        agentDir,
        profileTypes: ["api_key"],
      });
    },
    label: "OpenRouter",
    autoSelectOrder: 35,
    models: OPENROUTER_TTS_MODELS,
    voices: [defaultVoice],
    defaultModel: DEFAULT_OPENROUTER_TTS_MODEL,
    defaultVoice,
    defaultBaseUrl: OPENROUTER_BASE_URL,
    defaultTimeoutMs: 120_000,
    envKey: "OPENROUTER_API_KEY",
    normalizeSpeed: (speed, model) =>
      model.startsWith("elevenlabs/") ? Math.min(1.2, Math.max(0.7, speed)) : speed,
    responseFormats: OPENROUTER_TTS_RESPONSE_FORMATS,
    defaultResponseFormat: OPENROUTER_SPEECH_DEFAULTS.outputFormat,
    voiceCompatibleResponseFormats: ["mp3"],
    baseUrlPolicy: { kind: "canonical", aliases: ["https://openrouter.ai/v1"], allowCustom: true },
    apiErrorLabel: "OpenRouter TTS API error",
    missingApiKeyError: "OpenRouter API key missing",
    readExtraConfig: (raw) => ({ provider: asOptionalRecord(raw?.provider) }),
    extraJsonBodyFields: [{ configKey: "provider" }],
  });
}
