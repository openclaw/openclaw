import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionAutomation = {
  sessionsView: {
    manageAutomations: "Manage automations",
    deleteChat: "Delete chat",
    deleteChats: "Delete chats",
    deleteAutomationStopped: "Deletion stopped",
    deleteAutomationDenied:
      "You cannot pause every active job. Review access and current job settings in Automations before deleting.",
    deleteAutomationTarget: "{name} — Only delivers here.",
    deleteAutomationUnknown: "{name} — We can’t confirm this chat created it.",
    deleteAutomationAdmin:
      "Only an administrator can stop temporary automations when deleting a chat. They may keep running. Review them in Automations or cancel.",
    deleteAutomationRetired: "{name} — Already stopped. Recovery deadline unchanged.",
    deleteAutomationRetire: "Stopping ({count})",
    deleteAutomationRetention:
      "Recover these temporary jobs in Automations within {period}. After that, they’re deleted.",
    deleteAutomationPause: "Pausing ({count})",
    deleteAutomationKeep: "Staying paused ({count})",
    deleteAutomationUnchanged: "Not changing ({count})",
    deleteAutomationRunning: "These may keep running. Turn them off in Automations.",
    deleteAutomationCopies: "Edit or delete automations to remove copied chat text.",
    deleteAutomationKeepPaused: "Pauses still apply if deletion fails.",
    deleteAutomationPartial:
      "Could not confirm the pause for {name}. Confirmed pauses: {count}. No chats were deleted. Check job status in Automations before trying again.",
    archiveAutomationSkipped:
      "Only an administrator can pause these automations. They may still run.",
    archiveAutomationUnknown: "Couldn’t confirm whether automations paused. Check Automations.",
    archiveAutomationEnabledOne: "1 automation is still enabled.",
    archiveAutomationEnabledMany: "{count} automations are still enabled.",
    archiveAutomationUnknownOne: "Couldn’t confirm the status of 1 automation.",
    archiveAutomationUnknownMany: "Couldn’t confirm the status of {count} automations.",
    archiveAutomationChangedOne: "1 automation changed and was skipped.",
    archiveAutomationChangedMany: "{count} automations changed and were skipped.",
    archiveAutomationDisabledOne: "1 automation is off, but its update failed.",
    archiveAutomationDisabledMany: "{count} automations are off, but their updates failed.",
    archiveAutomationPaused: "{count} paused.",
    archiveAutomationCheck: "Check Automations.",
    archiveAdminOnly:
      "Only administrators can pause or end automations when archiving. Linked automations may keep running.",
    restoredReview: "Restored “{session}”. No automations were restarted.",
    restoredReviewAction: "Review paused jobs",
    restoredBatch:
      "Restored conversations. No automations were restarted. Review paused jobs in Automations.",
    resumeTitle: "Resume automations?",
    resumeMessage:
      "Choose which automations to resume in “{session}”. Some may have been paused before archiving.",
    resumeAction: "Resume selected",
    resumeCancel: "Keep paused",
    resumeNone: "No eligible paused automations found. Review other jobs in Automations.",
    resumeFailed:
      "Couldn’t confirm the automation’s status. Check Automations before trying again.",
    resumeChanged: "The conversation or automation changed. Nothing was resumed.",
    resumeResults: "Resume results",
    resumeSucceeded: "Resumed",
    resumeEnabled: "Already enabled",
    resumePaused: "Still paused",
    resumeSkipped: "Changed or unavailable · Not resumed",
    resumeUnknown: "Couldn’t confirm status",
    resumeRetry: "Retry failed",
    archiveAutomationRetired: "{count} retired.",
  },
} satisfies TranslationMap;

export const registerSessionAutomationEnglish = Object.assign(
  () => Object.assign(en.sessionsView, enSessionAutomation.sessionsView),
  { catalog: enSessionAutomation },
);
