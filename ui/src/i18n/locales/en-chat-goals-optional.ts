import type { TranslationMap } from "../lib/types.ts";
import { registerChatGoalsEnglish } from "./en-chat-goals.ts";
import { en } from "./en.ts";

const enChatGoalsOptional = {
  chat: {
    goals: {
      continuing: "Continuing",
      waiting: "Waiting",
      waitingSubagent: "Waiting for {count} subagent",
      waitingSubagents: "Waiting for {count} subagents",
      idle: "Paused until next reply",
      active: "Goal active",
      resuming: "Resuming goal…",
      invalidRequest: "Couldn’t update the goal. Check the objective and try again.",
      cancel: "Cancel goal entry",
      replaceTitle: "Replace goal objective?",
      replaceCompletedMessage: "Do you want to replace the current goal with the new goal?",
      replaceMessage: "Update the objective without changing the goal’s status.",
      goalChanged:
        "OpenClaw left your draft unchanged because the goal changed. Review this chat before trying again.",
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
