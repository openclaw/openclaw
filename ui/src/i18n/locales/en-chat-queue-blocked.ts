import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatQueueBlocked = {
  chat: {
    queue: {
      resume: "Resume",
      resuming: "Resuming queue…",
      resumePaused: "Resume paused",
      clearPaused: "Clear paused",
      clearPausedQueue: "Clear paused messages",
      removeQueuedMessage: "Remove queued message",
      reorderQueuedMessage: "Reorder queued message with the arrow keys",
      reorderUnavailable: "This message holds its place and cannot be reordered",
      editQueuedMessage: "Edit queued message",
      actionsForQueuedMessage: "Actions for queued message: {message}",
      moveEarlier: "Move earlier",
      moveLater: "Move later",
      messagePosition: "{message} is at position {position} of {count} in its group.",
      cancelEdit: "Cancel editing and keep the queued message",
      states: {
        followup: "Queued",
        waitingForAutomation: "Waiting for automation to finish",
        waitingForBackground: "Waiting for background work to finish",
        blockedByReview:
          "Queue paused. Review or discard the earlier held message in the conversation.",
        pausedByStop: "Queue paused",
        somePausedByStop: "{count} paused",
        paused: "Paused",
        pausedByStopReason: "You requested a stop",
        runningCommand: "Running command",
      },
      resumeAfterReview: "Review the provider’s findings to resume",
      resumeUnavailable: "You can’t send messages in this session",
    },
  },
} satisfies TranslationMap;

export const registerChatQueueBlockedEnglish = Object.assign(
  () => mergeCatalog(en, enChatQueueBlocked),
  { catalog: enChatQueueBlocked },
);
