import type { OpenClawConfig } from "../../config/types.js";
import type { RealtimeTranscriptionProviderConfig } from "../../realtime-transcription/provider-types.js";

const hostedOrigin = "wss://api.mistral.ai";

export function usesTranscriptionModelKey(cfg: OpenClawConfig) {
  const models = cfg.models?.providers?.mistral;
  return (
    cfg.talk?.transcription?.provider?.trim().toLowerCase() === "mistral" &&
    Boolean(models?.apiKey && /^https:\/\/api\.mistral\.ai(?:\/v1)?\/?$/.test(models.baseUrl))
  );
}

export function talkTranscriptionAuth(
  cfg: OpenClawConfig,
  provider: string,
  config: RealtimeTranscriptionProviderConfig,
  agentId?: string,
) {
  if (provider !== "mistral" || !usesTranscriptionModelKey(cfg)) {
    return undefined;
  }
  const baseUrl = config.baseUrl ?? process.env.MISTRAL_REALTIME_BASE_URL;
  if (
    baseUrl &&
    (typeof baseUrl !== "string" ||
      !/^(?:https|wss):\/\/api\.mistral\.ai(?:\/v1)?\/?$/.test(baseUrl.trim()))
  ) {
    return undefined;
  }
  return {
    endpoint: hostedOrigin + "/v1/audio/transcriptions/realtime",
    async resolveKey() {
      const { resolveTalkModelApiKey } = await import("./transcription-auth.runtime.js");
      return resolveTalkModelApiKey(cfg, provider, agentId);
    },
  };
}
