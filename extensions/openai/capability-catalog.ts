import type { PluginCapabilityCatalogHostEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildOpenAICompatibleTranscriptionProvider,
  buildOpenAIRealtimeTranscriptionProvider,
} from "./realtime-transcription-provider-factory.js";
import { buildOpenAIRealtimeVoiceProvider } from "./realtime-voice-provider-factory.js";
import { buildOpenAISpeechProvider } from "./speech-provider.js";

const catalog: PluginCapabilityCatalogHostEntry = (context) => ({
  speechProviders: [buildOpenAISpeechProvider()],
  realtimeTranscriptionProviders: [
    buildOpenAIRealtimeTranscriptionProvider(context),
    buildOpenAICompatibleTranscriptionProvider(context),
  ],
  realtimeVoiceProviders: [buildOpenAIRealtimeVoiceProvider(context)],
});

export default catalog;
