import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { transcribeMaynaAudio } from "./mayna-audio.js";
import { buildMaynaRealtimeTranscriptionProvider } from "./mayna-realtime-transcription-provider.js";
import { DEFAULT_MAYNA_MODEL } from "./mayna-shared.js";

export default definePluginEntry({
  id: "plivo-stt",
  name: "Plivo STT",
  description: "Plivo Mayna speech-to-text provider",
  register(api) {
    api.registerMediaUnderstandingProvider({
      id: "plivo",
      capabilities: ["audio"],
      defaultModels: { audio: DEFAULT_MAYNA_MODEL },
      autoPriority: { audio: 25 },
      transcribeAudio: transcribeMaynaAudio,
    });
    api.registerRealtimeTranscriptionProvider(buildMaynaRealtimeTranscriptionProvider);
  },
});
