import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    composer: {
      recallUnavailable:
        "Couldn’t load the full prompt. Your draft is unchanged. Press ArrowUp to try again.",
      recallRetry: "Couldn’t load earlier prompts. Press ArrowUp to retry.",
      recallExhausted:
        "Can’t recall earlier prompts. Return to your draft with ArrowDown, then reload the chat.",
    },
  },
} satisfies TranslationMap;

export const registerChatRecallEnglish = Object.assign(
  () => Object.assign(en.chat.composer, catalog.chat.composer),
  { catalog },
);
