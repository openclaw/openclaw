import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const reason = {
  delete: "This message did not run because the session was deleted.",
  reset: "This message did not run because the session was reset.",
  revoked: "This message did not run because access was revoked.",
  "restart-unrecoverable": "The Gateway restarted before this message ran.",
  overflow: "The queue was full, so this message did not run.",
  "policy-refused": "This message was blocked by a policy and did not run.",
  failed: "This message could not be started.",
};

const heldReason = {
  revoked:
    "An update from a background job was held back because permission to deliver it here couldn’t be confirmed.",
  "policy-refused":
    "An update from a background job was held back because command notifications are off.",
};
const checkFirst =
  "If you still need it, ask the agent to check what the job did before running it again.";

const catalog = {
  chat: {
    recovery: {
      claudeFiveHourLimit: "Claude Code’s 5-hour limit reached",
      claudeRateLimit: "Claude Code rate limit reached",
      tryAt: "Try again at {time}",
      tryingAt: "Trying again at {time}",
      limitResetsAt: "limit resets at {time}",
    },
    pendingInputs: {
      noActiveRun: "There’s no active reply to stop. Refresh the chat to see its latest status.",
      historyPending: "Chat history is still loading. Try again in a moment.",
      stuck: "The last reply is stuck. Start a new session.",
      steerQueued: "The message remains queued and hasn’t joined the current reply.",
      steerBusy: "OpenClaw is still handling this message. It remains queued for now.",
      steerIncompatible:
        "The current reply can’t take this message, so it waits for the next turn.",
      steerIncompatiblePaused: "The current reply can’t take this message.",
      steerPaused: "It stays paused until you choose Resume.",
      steerRefused: "Couldn’t steer this message. It remains queued.",
      steerUnavailable:
        "OpenClaw was restarting or suspended and couldn’t take this message. It remains queued. Steer it again once OpenClaw is available.",
      steerRecorded: "Last recorded result: {outcome}",
      steerNoActiveRun: "There is no active reply to guide. The message remains queued.",
      steerTargetEnded:
        "The reply ended before the message could join it. The message remains queued.",
      steerUnconfirmed:
        "It isn’t clear yet whether this message joined the reply. Chat checks the queue again as soon as it can.",
      steerConnectionLost:
        "The connection dropped before OpenClaw answered, so it isn’t clear yet whether this message joined the reply. Chat checks the queue when it reconnects.",
      steerNotSent:
        "The connection dropped before this message could be steered. It remains queued. Try again when Chat reconnects.",
      steerLabel: {
        queued: "Not joined",
        busy: "Still being handled",
        incompatible: "Waits for next turn",
        refused: "Couldn’t steer",
        no_active_run: "No active reply",
        target_ended: "Reply ended",
        unconfirmed: "Not confirmed",
      },
      steerWhy: "Why?",
      reason,
      heldReason,
      heldResult: {
        revoked: `${heldReason.revoked} ${checkFirst}`,
        "policy-refused": `${heldReason["policy-refused"]} ${checkFirst}`,
      },
      endCause: {
        ...reason,
        reset: `${reason.reset} Send it again if needed.`,
        "restart-unrecoverable": `${reason["restart-unrecoverable"]} Send it again.`,
        overflow: `${reason.overflow} Send it again.`,
        failed: `${reason.failed} Send it again.`,
      },
    },
  },
} satisfies TranslationMap;

export const registerChatSystemNoticeEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
