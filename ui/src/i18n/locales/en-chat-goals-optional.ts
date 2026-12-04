import type { TranslationMap } from "../lib/types.ts";
import { registerChatGoalsEnglish } from "./en-chat-goals.ts";
import { en } from "./en.ts";

const enChatGoalsOptional = {
  chat: {
    goals: {
      startHint: "Describe what “done” looks like.",
      editHint: "Save without starting a reply.",
      cancel: "Cancel goal entry",
      recoveryTitle: "Goal update not confirmed",
      recoveryHint: "Check the saved request. It won’t repeat a successful update.",
      checking: "Checking goal update…",
      checkOutcome: "Check outcome",
      refreshCurrent: "Review current goal",
      recoveryExpired:
        "This request expired after 24 hours. Review the current goal before changing it.",
      recoveryInvalid:
        "OpenClaw couldn’t restore the saved goal request. Review the current goal before making a new change.",
      replaceTitle: "Replace goal objective?",
      replaceCompletedMessage: "Do you want to replace the current goal with the new goal?",
      replaceMessage: "Update the objective without changing the goal’s status.",
      replaceRunningMessage: "Interrupt this reply, replace the objective, and resume the goal.",
      goalChanged:
        "OpenClaw left your draft unchanged because the goal or the active reply changed. Review this chat before trying again.",
      edit: "Edit goal",
      editUnavailable: "Goal editing is unavailable. Your draft is unchanged.",
      editFailed: "Couldn’t save the goal. Review its current status and try again.",
      empty: "No goal",
      editChip: "Edit",
      pause: "Pause goal",
      pauseChip: "Pause",
      resume: "Resume goal",
      resumeChip: "Resume",
      blockedResumeTitle: "Retry blocked goal?",
      blockedResumeDescription: "Retrying starts a new agent turn.",
      blockedResumeWithoutNote: "This goal is blocked. Retrying starts a new agent turn.",
      lastGoalNote: "Last goal note",
      resumeContext: "What changed? (optional)",
      keepBlocked: "Keep blocked",
      retryGoal: "Retry goal",
      resumeUnconfirmed: "Resume not confirmed",
      retryResume: "Retry resume",
      clear: "Clear goal",
      clearChip: "Clear",
      showDetails: "Show goal details",
      hideDetails: "Hide goal details",
    },
  },
} satisfies TranslationMap;

export const registerChatGoalsOptionalEnglish = Object.assign(
  () => {
    registerChatGoalsEnglish();
    Object.assign(en.chat.goals, enChatGoalsOptional.chat.goals);
  },
  { catalog: enChatGoalsOptional },
);
