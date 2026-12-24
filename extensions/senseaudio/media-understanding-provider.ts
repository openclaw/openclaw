import type { MediaUnderstandingProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { transcribeOpenAiCompatibleAudio } from "openclaw/plugin-sdk/provider-http";

const DEFAULT_SENSEAUDIO_AUDIO_BASE_URL = "https://api.senseaudio.cn/v1";
const DEFAULT_SENSEAUDIO_AUDIO_MODEL = "senseaudio-asr-pro-1.5-260319";

export const senseaudioMediaUnderstandingProvider: MediaUnderstandingProviderPlugin = {
  id: "senseaudio",
  capabilities: ["audio"],
  defaultModels: { audio: DEFAULT_SENSEAUDIO_AUDIO_MODEL },
  autoPriority: { audio: 40 },
  transcribeAudio: (params) =>
    transcribeOpenAiCompatibleAudio({
      ...params,
      provider: "senseaudio",
      defaultBaseUrl: DEFAULT_SENSEAUDIO_AUDIO_BASE_URL,
      defaultModel: DEFAULT_SENSEAUDIO_AUDIO_MODEL,
    }),
};
