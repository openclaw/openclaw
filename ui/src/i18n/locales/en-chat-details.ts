import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatDetails = {
  chat: {
    sidePanel: {
      conversationEmpty: "The conversation for this task.",
      reviewEmpty: "Open a change, file, image, or tool result to review it here.",
      browserUnavailableReason: {
        permission: "You need admin access to use Browser.",
        disconnected: "This Browser panel needs a Gateway connection to open.",
        unavailable: "Browser isn’t available on this Gateway.",
      },
      filesEmpty: "Browse files, artifacts, and changes from this session.",
      companionEmpty: "Ask a focused question about this session.",
      processesEmpty: "Inspect background commands and their output for this conversation.",
      subagentsEmpty: "Follow delegated work from this conversation.",
      desktopEmpty: "Connect to an available remote desktop.",
      portalEmpty: "Preview a web application running for this task.",
      discussionEmpty: "Open the shared discussion for this session.",
      dashboardEmpty: "This task does not have a dashboard yet.",
    },
    sessionDetails: {
      session: "Session details",
      environment: "Environment",
      context: "Context",
      contextMessages: "Messages & other",
      contextFiles: "Workspace files",
      contextTools: "Tool schemas",
      contextSkills: "Skills catalog",
      contextSystem: "System instructions",
      contextUnverified: "Unverified",
      contextOpen: "View context",
      contextLoading: "Loading context breakdown…",
      contextError: "Couldn’t load the context breakdown. Try again.",
      contextOffline: "Reconnect to load the context breakdown.",
      contextExactCount: "{used} of {limit} tokens",
      worktree: "Worktree",
      changes: "Changes",
      subagents: "Subagents",
      processes: "Processes",
      allSubagents: "All subagents",
      planSteps: "{completed} of {total} steps",
      showMore: "Show {count} more",
      showLess: "Show less",
      stopped: "Stopped",
      tally: {
        done: "{count} done",
        failed: "{count} failed",
        stopped: "{count} stopped",
        running: "{count} running",
        queued: "{count} queued",
      },
      createdBy: "Created by",
      owner: "Owner",
      participants: "{count} participants",
      participantHeading: "Participants ({count})",
      partialParticipantHeading: "Participants ({count}+)",
      recordedMessages: "Recorded messages only. Older sessions may have incomplete counts.",
      oneMessage: "1 message",
      messageCount: "{count} messages",
      peopleCount: "People: {count}.",
      moreParticipants: "{count} more participants",
      pullRequests: "Pull requests",
    },
  },
} satisfies TranslationMap;

export const registerChatDetailsEnglish = Object.assign(
  () => {
    Object.assign(en.chat.sessionDetails, enChatDetails.chat.sessionDetails);
    Object.assign(en.chat.sidePanel, enChatDetails.chat.sidePanel);
  },
  { catalog: enChatDetails },
);
