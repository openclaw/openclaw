import { resolveAgentDir } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  isProviderAuthProfileConfigured,
  isProviderAuthProfileConfiguredAsync,
} from "openclaw/plugin-sdk/provider-auth";
import type { RealtimeVoiceProviderPlugin } from "openclaw/plugin-sdk/realtime-voice";
import {
  assertXaiRealtimeVoiceRequestSupported,
  createXaiRealtimeVoiceProviderMetadata,
} from "./capability-provider-metadata-factory.js";
import { resolveXaiRealtimeApiKey } from "./realtime-voice-auth.runtime.js";
import { XaiRealtimeVoiceBridge } from "./realtime-voice-bridge.js";
import {
  normalizeXaiRealtimeBaseUrl,
  normalizeXaiRealtimeProviderConfig,
  XAI_REALTIME_DEFAULT_MODEL,
} from "./realtime-voice-config.js";

export function buildXaiRealtimeVoiceProvider(): RealtimeVoiceProviderPlugin {
  return {
    ...createXaiRealtimeVoiceProviderMetadata({
      isProviderAuthProfileConfigured,
      isProviderAuthProfileConfiguredAsync,
      resolveAgentDir,
    }),
    createBridge: (req) => {
      const config = normalizeXaiRealtimeProviderConfig(req.providerConfig);
      const model = config.model ?? XAI_REALTIME_DEFAULT_MODEL;
      assertXaiRealtimeVoiceRequestSupported(req);
      return new XaiRealtimeVoiceBridge({
        ...req,
        baseUrl: normalizeXaiRealtimeBaseUrl(config.baseUrl),
        model,
        voice: config.voice,
        vadThreshold: config.vadThreshold,
        silenceDurationMs: config.silenceDurationMs,
        prefixPaddingMs: config.prefixPaddingMs,
        reasoningEffort: config.reasoningEffort,
        sessionResumption: config.sessionResumption,
        resolveApiKey: () => resolveXaiRealtimeApiKey(config.apiKey, req.cfg, model, req.agentId),
      });
    },
  };
}
