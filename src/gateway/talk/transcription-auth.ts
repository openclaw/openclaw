import type { OpenClawConfig } from "../../config/types.js";
import type { RealtimeTranscriptionProviderConfig } from "../../realtime-transcription/provider-types.js";

const hostedOrigin = "wss://api.mistral.ai";

function isHostedBaseUrl(value: unknown, streaming = false) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url) {
    return false;
  }
  if (streaming && url.protocol === "https:") {
    url.protocol = "wss:";
  }
  const origin = streaming ? hostedOrigin : "https://api.mistral.ai";
  return url.href === origin + "/" || url.href === origin + "/v1" || url.href === origin + "/v1/";
}

export function usesTranscriptionModelKey(cfg: OpenClawConfig) {
  const models = cfg.models?.providers?.mistral;
  return (
    cfg.talk?.transcription?.provider?.trim().toLowerCase() === "mistral" &&
    Boolean(models?.apiKey && isHostedBaseUrl(models.baseUrl))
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
  if (baseUrl && !isHostedBaseUrl(baseUrl, true)) {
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
