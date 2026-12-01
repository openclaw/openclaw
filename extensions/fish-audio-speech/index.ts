import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildFishAudioMediaUnderstandingProvider } from "./media-understanding-provider.js";
import { buildFishAudioSpeechProvider } from "./speech-provider.js";

export default definePluginEntry({
  id: "fish-audio-speech",
  name: "Fish Audio Speech",
  description: "Hosted Fish Audio text-to-speech and speech-to-text providers",
  register(api) {
    api.registerSpeechProvider(buildFishAudioSpeechProvider());
    api.registerMediaUnderstandingProvider(buildFishAudioMediaUnderstandingProvider());
  },
});
