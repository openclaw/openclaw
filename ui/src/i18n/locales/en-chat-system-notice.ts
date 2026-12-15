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
    systemNotice: {
      browserHandback: "You handed the browser tab back to the agent.",
      browserSignInCancelled: "Browser sign-in was cancelled.",
    },
    recovery: {
      tryAt: "Try at {time}",
      tryingAt: "Trying again at {time}",
      limitResetsAt: "limit resets at {time}",
    },
    pendingInputs: {
      steerRefused: {
        no_active_run: "No reply is running. Your message stays queued.",
        target_ended: "This reply already ended. Your message stays queued.",
        delivery_unavailable: "This reply couldn’t take it. Message stays queued.",
        unavailable: "This reply can’t take it yet. Message stays queued.",
        incompatible: "Settings differ from this reply. Message stays queued.",
        busy: "This message is already being handled. Its position will update shortly.",
      },
      stuck: "The last reply is stuck. Start a new session.",
      steerUnconfirmed:
        "Couldn’t confirm whether this message joined the reply. Check its position before trying again.",
      steerLoadFailed: "Couldn’t load Steer. Your message is still queued. Reload and try again.",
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
