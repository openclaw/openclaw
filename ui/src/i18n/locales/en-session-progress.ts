import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionProgress = {
  sessionProgressCard: {
    title: "Progress",
    composerTitle: en.sessionProgressCard.composerTitle,
    stepCount: "Step {current} of {total}",
    hide: "Hide this card",
    noteLabel: "Progress note",
    dismiss: "Dismiss progress card",
    clearSaved: "Clear saved progress for everyone",
    clearFailed: en.sessionProgressCard.clearFailed,
    refresh: {
      label: "Refresh task progress",
      retry: "Retry progress refresh",
      pending: "Refreshing task progress…",
      failed: "OpenClaw couldn’t confirm a progress update.",
      timeout: "No new update yet. The agent may still be working.",
      updated: "Task progress updated",
    },
    widgetLabel: "Session progress",
    widgetLoading: "Loading session progress…",
    widgetEmpty: "No progress yet.",
    detailsEmptyTitle: "No saved progress yet.",
    detailsEmptyDescription: "Progress saved by this session appears here.",
    showInChat: "Show in chat",
    widgetUnavailable: "Couldn’t load progress. Try again.",
    widgetAccessDenied: "Select a session you can access or change sharing for this session.",
    countLabel: "{completed} of {total} completed",
    runtime: {
      running: "{count} running",
      queued: "{count} queued",
      waiting: "{count} waiting",
      waitingOn: "Waiting on {names}",
      failed: "{count} failed",
      stopped: "{count} stopped",
      backgroundCommand: "1 background command running",
      backgroundCommands: "{count} background commands running",
      backgroundWaiting: "Waiting for a background command",
      delegated: "Waiting for delegated work",
      queuedSelf: "Queued",
      working: "Working",
      idle: "No task running in this session",
      unknown: "Activity unavailable",
      offline: "Not connected to the Gateway. Activity may be out of date.",
    },
    activity: {
      updated: "Updated {time}",
      completed: "Completed {time}",
      failed: "Failed {time}",
      stopped: "Stopped {time}",
    },
    outcome: {
      completed: "Completed",
      failed: "Failed",
      stopped: "Stopped",
    },
    stepLabel: "{step}, {status}",
    status: {
      completed: "completed",
      failed: "failed",
      inProgress: "in progress",
      paused: "paused",
      pending: "pending",
      stopped: "stopped",
    },
    receipt: en.sessionProgressCard.receipt,
  },
} satisfies TranslationMap;

export const registerSessionProgressEnglish = Object.assign(
  () => {
    const { refresh, runtime, activity, outcome, status, ...labels } =
      enSessionProgress.sessionProgressCard;
    Object.assign(en.sessionProgressCard, labels);
    Object.assign(en.sessionProgressCard.refresh, refresh);
    Object.assign(en.sessionProgressCard.runtime, runtime);
    Object.assign(en.sessionProgressCard.activity, activity);
    Object.assign(en.sessionProgressCard.outcome, outcome);
    Object.assign(en.sessionProgressCard.status, status);
  },
  { catalog: enSessionProgress },
);
