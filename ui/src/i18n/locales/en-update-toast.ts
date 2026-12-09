import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Boot can show a Gateway update toast without loading the Settings update copy.
export const enUpdateToast = {
  updates: {
    run: {
      toast: {
        preparing: "Preparing OpenClaw update…",
        processing: "Updating OpenClaw…",
        succeeded: "OpenClaw updated",
        failed: "OpenClaw update failed",
        skipped: "OpenClaw update skipped",
        "rolled-back": "OpenClaw update rolled back",
        reviewOutcome: "Open Settings → Updates to review the result.",
      },
      reconnecting: "Reconnecting automatically. Update progress is saved on the gateway.",
      phase: {
        requested: "Requested",
        staging: "Staging",
        validating: "Validating",
        repairing: "Repairing",
        activating: "Activating",
        restarting: "Restarting",
        verifying: "Verifying",
        finished: "Finished",
      },
    },
    dialog: { reconnecting: "Reconnecting…" },
  },
} satisfies TranslationMap;

export function registerUpdateToastEnglish(): void {
  mergeCatalog(en, enUpdateToast);
}
