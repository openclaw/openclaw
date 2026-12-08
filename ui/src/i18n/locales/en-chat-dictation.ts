import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatDictation = {
  chat: {
    dictation: {
      connectionTooSlow:
        "Dictation took too long to connect. The recording was discarded. Try again.",
      busy: "Dictation is busy finishing earlier recordings. Try again in a moment.",
      notSetUp: "Dictation isn’t set up yet.",
      setUp: "Set up dictation",
    },
  },
} satisfies TranslationMap;

export const registerChatDictationEnglish = Object.assign(
  () => Object.assign(en.chat, enChatDictation.chat),
  { catalog: enChatDictation },
);
