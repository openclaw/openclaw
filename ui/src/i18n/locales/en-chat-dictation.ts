import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Loads with dictation capture; keep it out of the composer's startup copy.
const enChatDictation = {
  chat: {
    composer: {
      dictationAudioUnsupported: "Dictation can’t use the Gateway’s audio format.",
      dictationBrowserAudioUnsupported: "This browser can’t record the needed audio format.",
      dictationFailed: "Couldn’t transcribe your voice.",
    },
    dictation: {
      busy: "Dictation is busy finishing earlier recordings. Try again in a moment.",
      retry: "Retry",
      discard: "Discard",
      retained: "Recording {number}",
      save: "Save WAV",
      retrySelected: "Retry recording {number}",
      saveSelected: "Save recording {number}",
      discardSelected: "Discard recording {number}",
      retrying: "Retrying transcription…",
      notSetUp: "Dictation isn’t set up yet.",
      setUp: "Set up dictation",
    },
  },
} satisfies TranslationMap;

export const registerChatDictationEnglish = Object.assign(() => mergeCatalog(en, enChatDictation), {
  catalog: enChatDictation,
});
