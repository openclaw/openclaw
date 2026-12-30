import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatQuestions = {
  chat: {
    questions: {
      eyebrow: "Waiting for your answer",
    },
  },
} satisfies TranslationMap;

export const registerChatQuestionsEnglish = Object.assign(
  () => {
    Object.assign(en.chat.questions, enChatQuestions.chat.questions);
  },
  { catalog: enChatQuestions },
);
