import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildPlivoSpeechProvider } from "./speech-provider.js";

export default definePluginEntry({
  id: "plivo-tts",
  name: "Plivo TTS",
  description: "Plivo Koyal text-to-speech provider",
  register(api) {
    api.registerSpeechProvider(buildPlivoSpeechProvider());
  },
});
