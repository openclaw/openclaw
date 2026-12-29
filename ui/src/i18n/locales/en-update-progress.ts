import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

export const enUpdateProgress = {
  updates: {
    run: {
      toast: {
        preparing: "Preparing OpenClaw update…",
        processing: "Updating OpenClaw…",
        failed: "OpenClaw couldn’t finish the update.",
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

export function registerUpdateProgressEnglish(): void {
  mergeCatalog(en, enUpdateProgress);
}
