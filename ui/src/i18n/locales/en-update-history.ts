import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Only Settings → Updates history reads this copy; it stays out of the chat boot chunk.
const enUpdateHistory = {
  updates: {
    history: {
      title: "Update history",
      summary: {
        succeeded: "Updated to {version} in {total}.",
        succeededDowntime: "Updated to {version} in {total} · Gateway was down {downtime}.",
        took: "Took {total}.",
        none: "No finished update recorded yet.",
      },
      channel: "{channel} channel",
      update: "Update",
      recent: "Recent updates",
      total: "Total",
      downtime: "Downtime",
      down: "Down",
      gatewayDown: "Gateway down",
      notRecorded: "Not recorded",
      restartPhase: "Restart phase",
      downtimeNotRecorded: "Downtime not recorded",
      pluginsTail: "Plugin catch-up after the update: {duration}",
      updater: {
        release: "Side-by-side update",
        legacy: "In-place update",
      },
      updaterGroup: {
        release: "Side-by-side updates",
        legacy: "In-place updates",
      },
      stats: {
        last: "Last update",
        downtime: "Gateway downtime",
        lastUpdate: "During the last update",
        typical: "Typical downtime",
        median: "Median of {count} updates",
        count: "Updates on record",
        kinds: "{release} side-by-side · {legacy} in-place",
        quiet: "{count} with no version change",
      },
      quiet: "Checks and rebuilds with no version change ({count})",
      totalOf: "Total {total}.",
      unstaged: "Stage timings weren't recorded for this update.",
      warnings: "Warnings ({count})",
      breakdown: "Run breakdown",
      stages: "Stages",
      other: "Other",
      status: "Status",
      clockSkew: "Clock skew: the recorded times for this step are not usable.",
      open: "unknown",
      trigger: {
        chat: "Chat",
        "control-ui": "Control UI",
        cli: "CLI",
        campaign: "Automatic",
        "mac-app": "Mac app",
        api: "API",
      },
      runStatus: {
        running: "Running",
        succeeded: "Succeeded",
        failed: "Failed",
        "rolled-back": "Rolled back",
        skipped: "Skipped",
      },
      admission: {
        title: "Admission checks",
        config: "Config",
        "database-schema": "Database schema",
        "node-runtime": "Node runtime",
        "plugin-availability": "Plugin availability",
        ok: "passed",
        warn: "warning",
        refuse: "refused",
        missing: "not recorded",
      },
      failure: {
        title: "What went wrong",
        failedStep: "Failed at {step}.",
        nextStep:
          "Retry the update. If it fails again, copy the debug report and attach it to a bug report.",
        rollback: "Gateway is running {version} again.",
        rollbackPast: "This update rolled back to {version}.",
        rollbackServing: "This update rolled back to {version}. Gateway is now running {serving}.",
        stderr: "Error output",
        retry: "Retry update",
      },
      report: {
        copy: "Copy debug report",
        preparing: "Preparing debug report…",
        preview: "Debug report",
        hint: "Review it before you share it. Tokens, private hosts, IP addresses and home folders are removed.",
        copied: "Copied to the clipboard.",
        copyFailed: "Couldn't copy. Select the text and copy it.",
        copyAgain: "Copy",
        close: "Close",
      },
      older: {
        show: "Show older updates",
        hide: "Hide older updates",
        date: "Date",
        versions: "Versions",
        trigger: "Trigger",
        method: "Method",
        previous: "Previous",
        next: "Next",
        page: "Page {page} of {pages}",
      },
    },
  },
} satisfies TranslationMap;

export const registerUpdateHistoryEnglish = Object.assign(
  () => {
    Object.assign(en.updates, enUpdateHistory.updates);
  },
  { catalog: enUpdateHistory },
);
