import type {
  RealtimeTranscriptionProviderPlugin,
  RealtimeVoiceProviderPlugin,
  SpeechProviderPlugin,
} from "./capability-provider.types.js";

export type PluginCapabilityCatalog = {
  speechProviders?: readonly SpeechProviderPlugin[];
  realtimeTranscriptionProviders?: readonly RealtimeTranscriptionProviderPlugin[];
  realtimeVoiceProviders?: readonly RealtimeVoiceProviderPlugin[];
};
