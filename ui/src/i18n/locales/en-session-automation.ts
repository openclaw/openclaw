import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionAutomation = {
  sessionsView: {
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
    resumeTitle: "Resume an automation?",
    resumeMessage:
      "Choose a paused automation created in “{session}”. It may have been paused before archiving. Review other jobs in Automations.",
    resumeAction: "Resume selected",
    resumeCancel: "Keep paused",
    resumeNone: "No eligible paused automations found. Review other jobs in Automations.",
    resumeFailed:
      "Couldn’t confirm the automation’s status. Check Automations before trying again.",
    resumeChanged: "The conversation or automation changed. Nothing was resumed.",
    resumeDone: "Resumed “{job}”.",
    archiveAutomationRetired: "{count} retired.",
  },
} satisfies TranslationMap;

export const registerSessionAutomationEnglish = Object.assign(
  () => Object.assign(en.sessionsView, enSessionAutomation.sessionsView),
  { catalog: enSessionAutomation },
);
