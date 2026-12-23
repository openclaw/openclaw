import type { MediaUnderstandingProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { transcribeOpenAiCompatibleAudio } from "openclaw/plugin-sdk/provider-http";

const DEFAULT_MISTRAL_AUDIO_BASE_URL = "https://api.mistral.ai/v1";
const DEFAULT_MISTRAL_AUDIO_MODEL = "voxtral-mini-latest";

export const mistralMediaUnderstandingProvider: MediaUnderstandingProviderPlugin = {
  id: "mistral",
  capabilities: ["audio"],
  defaultModels: { audio: DEFAULT_MISTRAL_AUDIO_MODEL },
  autoPriority: { audio: 50 },
  transcribeAudio: async (req) =>
    await transcribeOpenAiCompatibleAudio({
      ...req,
      baseUrl: req.baseUrl ?? DEFAULT_MISTRAL_AUDIO_BASE_URL,
      defaultBaseUrl: DEFAULT_MISTRAL_AUDIO_BASE_URL,
      defaultModel: DEFAULT_MISTRAL_AUDIO_MODEL,
    }),
};
