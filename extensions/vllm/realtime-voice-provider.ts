import { createRealtimeVoiceAudioQueue } from "openclaw/plugin-sdk/realtime-voice-audio-queue";
import {
  createLazyRealtimeVoiceBridgeLifecycle,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type InternalRealtimeVoiceProviderCapabilities,
  type RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const isConfigured: NonNullable<RealtimeVoiceProviderPlugin["isConfigured"]> = ({
  providerConfig,
}) =>
  Boolean(
    normalizeOptionalString(providerConfig.baseUrl) &&
    normalizeOptionalString(providerConfig.model),
  );

const capabilities: InternalRealtimeVoiceProviderCapabilities = {
  transports: ["gateway-relay"],
  inputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
  outputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
  supportsToolCalls: false,
  supportsAgentConsult: false,
  supportsBargeIn: false,
};

export const vllmOmniRealtimeVoiceProvider: RealtimeVoiceProviderPlugin = {
  id: "vllm-omni-duplex",
  label: "vLLM-Omni Duplex",
  capabilities,
  isConfigured,
  isConfiguredAsync: async (params) => isConfigured(params),
  createBridge: (request) => {
    let acceptsAudio = false;
    const pending = createRealtimeVoiceAudioQueue("drop-oldest", () =>
      request.onError?.(new Error("vLLM-Omni realtime input queue overflow")),
    );
    const lifecycle = createLazyRealtimeVoiceBridgeLifecycle({
      label: "vLLM-Omni Duplex",
      request,
      load: async (req) =>
        (await import("./realtime-voice-bridge.js")).createVllmOmniVoiceBridge(req),
      clearPending: () => {
        acceptsAudio = false;
        pending.clear();
      },
      onConnected: (bridge, isCurrent) => {
        for (const chunk of pending.drain()) {
          if (!isCurrent()) {
            return;
          }
          bridge.sendAudio(chunk);
        }
        acceptsAudio = isCurrent();
      },
    });
    return {
      outputAudioMode: "continuous",
      connect: lifecycle.connect,
      close: lifecycle.close,
      isConnected: () => lifecycle.bridge?.isConnected() ?? false,
      sendAudio: (audio) => {
        if (acceptsAudio) {
          lifecycle.bridge?.sendAudio(audio);
        } else if (lifecycle.isActive()) {
          pending.enqueue(audio);
        }
      },
      setMediaTimestamp: () => {},
      acknowledgeMark: () => {},
      submitToolResult: () => {
        throw new Error("vLLM-Omni duplex Talk does not support tools");
      },
    };
  },
};
