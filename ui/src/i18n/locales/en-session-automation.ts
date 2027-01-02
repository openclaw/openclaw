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
    deleteAutomationKeepPaused: "Pauses still apply if deletion fails.",
    deleteAutomationUnpaused: "Couldn’t confirm that “{name}” is paused. No chats were deleted.",
    deleteAutomationPaused: "Already paused, and staying off: {names}.",
    deleteAutomationLost:
      "The chat wasn’t deleted because the connection was lost. Some of its automations may already be paused.",
    deleteAutomationsLost:
      "The chats weren’t deleted because the connection was lost. Some of their automations may already be paused.",
    deleteAutomationKeep: "Staying paused ({count})",
    deleteAutomationUnchanged: "Not changing ({count})",
    deleteAutomationRunning: "These may keep running. Turn them off in Automations.",
    deleteAutomationCopies: "Edit or delete automations to remove copied chat text.",
    automationsStillOn: "Still on: {names}. Scheduled runs continue.",
    automationsPause: "Pause",
    automationsAdminOnly:
      "Only an administrator can pause {names}. Scheduled runs continue until then.",
    automationsUnchecked: "Couldn’t load this chat’s automations.",
    automationsTryAgain: "Try again",
    automationsPauseUnknown: "Couldn’t confirm whether these automations are paused: {names}.",
    automationsPaused: "Automations paused.",
    automationsNotUpdated:
      "Some automations are off, but couldn’t be updated. Check them in Automations.",
    archiveAutomationSkipped:
      "Only an administrator can pause these automations. They may still run.",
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
    resumeChanged: "The conversation or automation changed. Nothing was resumed.",
    resumeResults: "Resume results",
    resumeSucceeded: "Resumed",
    resumeEnabled: "Already enabled",
    resumePaused: "Still paused",
    resumeSkipped: "Changed or unavailable · Not resumed",
    resumeUnknown: "Couldn’t confirm status",
    resumeRetry: "Retry failed",
  },
} satisfies TranslationMap;

export const registerSessionAutomationEnglish = Object.assign(
  () => Object.assign(en.sessionsView, enSessionAutomation.sessionsView),
  { catalog: enSessionAutomation },
);
