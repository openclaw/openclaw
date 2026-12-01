import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Loads with dictation capture; keep it out of the composer's startup copy.
const enChatDictation = {
  chat: {
    composer: {
      voiceClipPreview: "Voice clip preview",
      voiceClipPreparing: "Finishing voice clip…",
      voiceClipTranscript: "Transcript",
      voiceClipNoTranscript: "No speech was transcribed.",
      voiceClipTranscriptOnly: "Use transcript only",
      voiceClipNativeReady: "This model route supports audio input.",
      voiceClipSendAudio: "Send audio and transcript",
      voiceClipDismiss: "Discard clip",
      voiceClipUnsupported:
        "This model route cannot receive the audio clip. Use the transcript only or choose a model route that supports audio input.",
    },
    dictation: {
      busy: "Dictation is busy finishing earlier recordings. Try again in a moment.",
    },
  },
} satisfies TranslationMap;

export const registerChatDictationEnglish = Object.assign(() => mergeCatalog(en, enChatDictation), {
  catalog: enChatDictation,
});
