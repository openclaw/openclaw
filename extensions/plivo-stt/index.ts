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
      // Transcribe files with Mayna only when the user names it as the audio model.
      autoSelect: { audio: false },
      defaultModels: { audio: DEFAULT_MAYNA_MODEL },
      transcribeAudio: transcribeMaynaAudio,
    });
    api.registerRealtimeTranscriptionProvider(buildMaynaRealtimeTranscriptionProvider);
  },
});
