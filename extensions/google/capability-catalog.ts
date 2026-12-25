import type { PluginCapabilityCatalogHostEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildGoogleRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";
import { createLazyGoogleRealtimeVoiceProvider } from "./realtime-voice-lazy.js";
import { buildGoogleSpeechProvider } from "./speech-provider.js";

export default ((context) => ({
  speechProviders: [buildGoogleSpeechProvider()],
  realtimeTranscriptionProviders: [buildGoogleRealtimeTranscriptionProvider(context)],
  realtimeVoiceProviders: [createLazyGoogleRealtimeVoiceProvider()],
})) satisfies PluginCapabilityCatalogHostEntry;
