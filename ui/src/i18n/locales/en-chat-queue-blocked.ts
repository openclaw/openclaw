import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatQueueBlocked = {
  chat: {
    queue: {
      resumeAfterReview: "Review the provider’s findings to resume",
      resumeUnavailable: "You can’t send messages in this session",
    },
  },
} satisfies TranslationMap;

export const registerChatQueueBlockedEnglish = Object.assign(
  () => {
    Object.assign(en.chat.queue, enChatQueueBlocked.chat.queue);
  },
  { catalog: enChatQueueBlocked },
);
