import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatCi = {
  chat: {
    pullRequests: {
      checksQueued: "Queued",
      checksSkippedCount: "{count} skipped",
      checksLoading: "Loading jobs and steps…",
      checksEmpty: "No check details are available for this commit.",
      checksUnavailable: "Couldn’t load all CI details. Try again or open the checks on GitHub.",
      checksStale:
        "Some CI details are unavailable or out of date. Try again or open the job on GitHub.",
      checksRateLimited:
        "GitHub is limiting requests for CI details. Any CI details shown may be out of date.",
      checksRetryAfter: "Try again in {duration}.",
      checksNoSteps: "This check does not provide GitHub Actions steps.",
      checksStepsUnavailable: "Step details are not available yet.",
      openJob: "Open job on GitHub",
      openCheck: "Open check details",
      automationLabel: "Pull request automations",
      automationAutoFix: "Auto-fix CI & address comments",
      automationAutoMerge: "Auto-merge when ready",
      automationAutoArchive: "Auto-archive on merge or close",
      automationAutoArchiveSession: "Auto-archive session",
      automationAutoFixDescription: "Fix failures and respond to review comments",
      automationAutoMergeDescription: "Once repository requirements are satisfied",
      automationAutoArchiveDescription: "After merge or close, with no work pending",
      automationSchedulerDisabled: "The scheduler is disabled. Enabled automations won’t run.",
      automationSessionRequired:
        "Automations need a verified session identity. Reopen this session and try again.",
      automationReadRequired: "You need read access to view automations.",
      automationAdminRequired: "You need admin access to change automations.",
      automationLoadFailed: "Couldn’t load automations. Try again.",
      automationSaveFailed:
        "Couldn’t confirm the change. Select Try again to reload the automation settings without repeating the change.",
      automationScheduleDisabled:
        "OpenClaw turned off this automation because it couldn’t schedule the next run. Scheduling errors: {count}.",
      automationFailureDisabled: "Automatically disabled after {count} failed replies.",
      automationLastError: "Couldn’t complete this automation: {error}",
      automationRetry: "Try again",
    },
  },
} satisfies TranslationMap;

export const registerChatCiEnglish = Object.assign(
  () => Object.assign(en.chat.pullRequests, enChatCi.chat.pullRequests),
  { catalog: enChatCi },
);
