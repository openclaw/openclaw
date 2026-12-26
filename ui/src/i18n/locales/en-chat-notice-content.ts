import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    systemNotice: {
      guardian: {
        approvedSummary: "Guardian approved {action}.",
        deniedLabel: "Guardian review ended without approval",
        deniedSummary: "{action} · risk: {risk}\n\n{rationale}",
        warningLabel: "Guardian warning",
        warningFallback: "Guardian reported a warning without details.",
        strictReviewRequiredLabel: "Guardian review required",
        strictReviewRequiredSummary: "Guardian is reviewing this action before it can continue.",
        requestedAction: "Requested action",
        unknownRisk: "unknown",
        noRationale: "No rationale was provided.",
      },
      modelSignIn: "OpenClaw couldn’t sign in. Check your account in Models.",
      managedRules:
        "OpenClaw couldn’t apply one of your organization’s rules. Ask your admin to review it.",
      updateFailed: "OpenClaw couldn’t finish the update",
      restartFailed: "OpenClaw couldn’t restart",
      restartRequired: "Restart OpenClaw to apply the changes.",
      automationSkipped: "An automation didn’t run",
      automation: "This automation",
      automationName: "“{name}”",
      paused: "{name} is paused",
      fixSchedule: "Check the schedule in Automations and fix any errors before you resume it.",
      restoreChat: "Restore the chat that started this automation or recreate it in another chat.",
      deliveryFailed: "{name} finished, but delivery failed",
      notStarted: "{name} couldn’t start",
      taskWaiting: "A task needs your input.",
      automationFailed: "An automation failed",
      automationIncomplete: "{name} couldn’t finish all its checks",
      incomplete: "Results may be incomplete. Review the missing items in Automations.",
      reviewAutomation: "Open Automations to review the run.",
      checkDelivery:
        "OpenClaw couldn’t confirm delivery. Check for the message before running the automation again.",
      alreadyDelivered: "This run sent a message. Check it before running the automation again.",
      noDelivery: "The scheduled message didn’t arrive. Check the destination in Automations.",
      snooze: "OpenClaw couldn’t snooze this session",
      snoozeAgain: "Ask OpenClaw to try again.",
      checkSnooze:
        "OpenClaw couldn’t confirm the snooze. Check whether this session is snoozed before asking for a new time.",
      checkArchive:
        "OpenClaw couldn’t confirm the archive. Check whether this session is archived before trying again.",
      files: "Some files were too large to save",
      download:
        "OpenClaw saved your other changes. To keep these files, open Files, select each one, and choose Download.",
      commits:
        "OpenClaw saved the file changes without the Git commits. Review the changes before committing them.",
      images: "OpenClaw couldn’t load one or more images",
      resendImages: "Send the missing images again.",
      helperResult: "A helper’s result couldn’t reach this chat",
      openHelper: "Open the helper’s chat in Codex to see the result.",
      taskSaved: "Task update saved.",
      viewTaskUpdate: "View update",
      backgroundResult: "OpenClaw couldn’t deliver a background task’s result",
      restoreAccess:
        "The person who started the task lost access. Ask an admin to restore it, then start the task again.",
      requestAgain:
        "OpenClaw couldn’t verify the original sign-in. Send a new message to start the task again.",
      modelReverted:
        "The selected model didn’t work. OpenClaw switched back to the previous model.",
      accessChanged:
        "This model doesn’t support the previous access level. OpenClaw switched to {level}.",
      recoveredOutput: "Command output recovered after restart",
      recoveredOutputUnseen: "The agent didn’t see this output, and no reply was started.",
      recentLabel: "Only recent messages were available",
      recent: "Your full history is saved. Older messages weren’t included in this reply.",
      busy: "Some connected tools are busy. Try your request again in a moment.",
      tools: "Some connected tools couldn’t restart",
      askAdmin: "Ask whoever manages OpenClaw for help, then try again.",
      workspace: "OpenClaw couldn’t start work on your files",
      readFiles: "OpenClaw couldn’t read your files",
      rules: "OpenClaw couldn’t apply your custom rules. Review them before continuing.",
      hookFailed: "“{name}” couldn’t complete the request",
      checkService: "Check the service and try again.",
      delayed: "Your message is still queued. OpenClaw hasn’t confirmed delivery yet.",
      remote: "The command didn’t finish successfully on your device",
      checkDevice: "Check the device before trying again.",
      helper: "Helper",
      started: "Helper started",
      helperUpdate: "Helper update",
      helperStarting: "The helper is taking longer than usual to start.",
      helperWaiting: "Still waiting for the helper to respond.",
      updatesStopped:
        "Progress updates stopped. The task may still be running. Ask for its status before starting it again.",
      helperFailed: "A helper couldn’t finish its task",
      taskFailed: "A background task failed",
      taskRetry: "Ask OpenClaw to check the task and try again.",
      taskInput: "A background task needs your input. Send a message to continue.",
    },
  },
} satisfies TranslationMap;

export const registerChatNoticeContentEnglish = Object.assign(
  () => {
    const { guardian, ...labels } = catalog.chat.systemNotice;
    Object.assign(en.chat.systemNotice, labels);
    Object.assign(en.chat.systemNotice.guardian, guardian);
  },
  { catalog },
);
