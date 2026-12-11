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
    pendingInputs: {
      steerRefused: {
        no_active_run: "There’s no active reply to steer. This message will stay queued.",
        target_ended:
          "This reply ended before the message could join it. Your message is still queued.",
        delivery_unavailable:
          "This reply couldn’t receive the message. Your message is still queued. Try again.",
        unavailable: "This reply can’t accept the message yet. It will stay queued.",
        incompatible:
          "This message uses different settings from the current reply. It will stay queued.",
        busy: "This message is already being handled. Its position will update shortly.",
      },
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
