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
      stuck: "The last reply is stuck. Start a new session.",
      steerUnconfirmed:
        "Couldn’t confirm whether this message joined the reply. Check its position before trying again.",
      reason,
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
