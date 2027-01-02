import {
  resolveBoundSpeechApiKey,
  createOpenAiCompatibleSpeechProvider,
  type SpeechProviderPlugin,
} from "openclaw/plugin-sdk/speech-provider";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEEPINFRA_BASE_URL,
  DEEPINFRA_TTS_FALLBACK_MODELS,
  normalizeDeepInfraModelRef,
} from "./media-models.js";
import type { DeepInfraSurfaceModel } from "./media-models.js";
import { DEEPINFRA_SPEECH_DEFAULTS } from "./model-profiles/speech.generated.js";
import responseFormats from "./speech-formats.json" with { type: "json" };

export function buildDeepInfraSpeechProvider(options?: {
  ttsModels?: readonly DeepInfraSurfaceModel[];
}): SpeechProviderPlugin {
  const ids =
    options?.ttsModels && options.ttsModels.length > 0
      ? options.ttsModels.map((model) => model.id)
      : [...DEEPINFRA_TTS_FALLBACK_MODELS];
  const defaultModel = ids[0] ?? DEEPINFRA_TTS_FALLBACK_MODELS[0];
  const defaultVoice = DEEPINFRA_SPEECH_DEFAULTS.voice;
  return createOpenAiCompatibleSpeechProvider({
    id: "deepinfra",
    resolveSavedApiKey: ({ cfg, agentDir }) =>
      resolveBoundSpeechApiKey({
        provider: "deepinfra",
        cfg,
        agentDir,
        baseUrl: DEEPINFRA_BASE_URL,
      }),
    label: "DeepInfra",
    autoSelectOrder: 45,
    models: ids,
    voices: [defaultVoice],
    defaultModel,
    defaultVoice,
    defaultBaseUrl: DEEPINFRA_BASE_URL,
    defaultTimeoutMs: 120_000,
    envKey: "DEEPINFRA_API_KEY",
    responseFormats,
    defaultResponseFormat: DEEPINFRA_SPEECH_DEFAULTS.outputFormat,
    voiceCompatibleResponseFormats: ["mp3", "opus"],
    baseUrlPolicy: { kind: "trim-trailing-slash" },
    normalizeModel: normalizeDeepInfraModelRef,
    apiErrorLabel: "DeepInfra TTS API error",
    missingApiKeyError: "DeepInfra API key missing",
    readExtraConfig: (raw) => ({ extraBody: asOptionalRecord(raw?.extraBody) }),
    extraJsonBodyFields: [{ configKey: "extraBody", requestKey: "extra_body" }],
  });
}
