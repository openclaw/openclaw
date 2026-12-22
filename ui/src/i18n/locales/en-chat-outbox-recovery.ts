import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    queue: {
      steerQueuedMessage: "Steer queued message",
      resume: "Resume",
      resumePaused: "Resume paused",
      clearPaused: "Clear paused",
      clearPausedQueue: "Clear paused messages",
      removeQueuedMessage: "Remove queued message",
      reorderQueuedMessage: "Reorder queued message with the arrow keys",
      reorderUnavailable: "This message holds its place and cannot be reordered",
      editQueuedMessage: "Edit queued message",
      moreActions: "More queued message actions",
      cancelEdit: "Cancel editing and keep the queued message",
      states: {
        followup: "Queued",
        blockedByReview:
          "Queue paused. Review or discard the earlier held message in the conversation.",
        pausedByStop: "Queue paused",
        somePausedByStop: "{count} paused",
        paused: "Paused",
        pausedByStopReason: "You requested a stop",
        runningCommand: "Running command",
      },
    },
    privateDraftReload: {
      title: "Unsent Incognito draft",
      description:
        "This draft stays only in this tab. Copy its text or download its attachments before discarding it to refresh. Keeping this tab open leaves the draft unchanged.",
      text: "Draft text",
      copy: "Copy text",
      goal: "This draft includes an unsent goal change.",
      reading:
        "Some attachments are still being read. Keep this tab open, then review the draft again when they finish.",
      copyFailed: "Couldn’t copy the text. Select it in the text field and copy it manually.",
      attachmentUnavailable:
        "This attachment is no longer available to download. Keep the draft open and recover the original file before discarding it.",
      download: "Download {name}",
      discard: "Discard this draft and refresh",
      keep: "Keep in this tab",
    },
    outboxRecoveryReviewTitle: "Review in this session?",
    outboxRecoveryConfirm: "Add this saved copy to “{chat}” for review? Nothing will be sent.",
    outboxRecoveryRestore: "Restore",
    outboxRecoveryConflict:
      "Keep or clear the draft and pending messages in this session first, or open another non-Incognito session. Your saved copy is unchanged.",
    outboxRecoveryDestinationMismatch:
      "This saved action belongs to another session or agent. Open its original destination to restore it. Your saved copy is unchanged.",
    outboxRecoveryDestinationUnavailable:
      "This saved action’s original destination cannot be verified. Review its contents and recreate it in the intended session. Your saved copy is unchanged.",
    outboxRecoveryDraft: "Draft",
    outboxRecoveryQueued: "Unsent",
    outboxRecoverySource: "from {chat}",
    outboxRecoveryUpdated: "Last updated {time}",
    outboxRecoveryGoal: "Includes an unsent goal change",
    outboxRecoveryReply: "Reply to: {text}",
    outboxRecoveryAttachments: "Attachments: {files}",
    outboxRecoveryDelete: "Delete",
    outboxRecoveryDeleteTitle: "Delete this saved copy?",
    outboxRecoveryDeleteConfirm:
      "This removes the draft and any saved messages or attachments shown with it from this browser. It cannot be undone. Messages already sent to a session won’t be deleted.",
    outboxRecoveryDeleteConflict:
      "This saved copy changed while you were reviewing it. Nothing was deleted. Reload and review it again.",
  },
} satisfies TranslationMap;

export const registerChatOutboxRecoveryEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
