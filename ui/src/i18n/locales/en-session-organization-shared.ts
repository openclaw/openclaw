import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionOrganizationShared = {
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
    forkSession: "Fork session",
    renameSession: "Rename session",
    verbose: "Verbose",
    reasoning: "Reasoning",
    title: "Sessions",
    subtitle: "Browse sessions and manage per-session overrides.",
    archivedOnlyTooltip: "Show only archived sessions.",
    viaChannel: "via {channel}",
    transcriptSearchArchivedExcluded:
      "{count} archived chats excluded; open a session to restore its searchable history.",
    archiveReasonManual: "Archived manually",
    archiveReasonAgeRetention: "Automatically archived by age retention",
    archiveReasonActiveSessionCap:
      "Automatically archived because the active-session limit was reached",
    archiveReasonStaleDashboard: "Automatically archived after inactivity",
    archiveReasonRestartRecovery: "Archived when a replacement session was recovered",
    goal: "Goal",
    pinRootSessionsOnly: "Only root sessions can be pinned; pin the parent session instead.",
    copyTranscriptChanged: "Conversation changed while copying. Try again.",
    openWindowBlocked: "Allow pop-ups for this site, then try again.",
    splitUnavailable: "Open a session on a wide screen to use split view.",
    moveSession: "Move session…",
    moveSessionTitle: "Move session",
    moveSessionFailed: "Couldn’t move this session. Try again.",
    moveSessionGatewayTarget: "Gateway",
    movingSession: "Moving to {target}…",
    movingSessionGeneric: "Moving session…",
    stopWorker: "Stop session on device…",
    stopWorkerConfirm: "Stop “{session}” on its device?",
    stopWorkerDescription:
      "This session stops working on its device after saving workspace changes. Your conversation and saved changes stay.",
    stopWorkerConfirmAction: "Stop",
    stopCloudWorker: "Stop cloud device…",
    stopCloudWorkerConfirm: "Stop this cloud device?",
    stopCloudWorkerTarget: "Session: {session}",
    stopCloudWorkerDescription:
      "The session stops working on it and the cloud device is released. Your conversation and accepted changes stay.",
    lifecycleIdentityRequired: "This action needs a saved session.",
    stopCloudWorkerConfirmAction: "Stop",
    deleteSessionStale: "The connection changed before “{session}” was deleted. Try again.",
    newGroupPrompt: "New group name",
    newGroupTitle: "New group",
    newGroupCreate: "Create group",
    newGroupFailed: "Couldn’t create the group. Try again.",
    newGroupStale: "The connection changed before the group was saved. Try again.",
  },
  worktrees: {
    title: "Managed worktrees",
    subtitle: "Isolated repository checkouts owned by OpenClaw.",
  },
} satisfies TranslationMap;

export const registerSessionOrganizationSharedEnglish = Object.assign(
  () => {
    Object.assign(en.sessionsView, enSessionOrganizationShared.sessionsView);
    Object.assign(en.worktrees, enSessionOrganizationShared.worktrees);
  },
  { catalog: enSessionOrganizationShared },
);
