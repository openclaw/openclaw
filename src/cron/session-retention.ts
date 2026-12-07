// Cron run-session retention shared by the reaper and the registry sweep.
import { parseDurationMs } from "../cli/parse-duration.js";
import type { CronConfig } from "../config/types.cron.js";

/** Default retention for completed isolated cron run sessions. */
export const DEFAULT_CRON_SESSION_RETENTION_MS = 24 * 3_600_000;

/**
 * Resolves cron run-session retention. `false` and zero durations disable pruning;
 * unset values and unparseable strings fall back to the caller's default window.
 */
export function resolveCronSessionRetentionMs(
  cronConfig: CronConfig | undefined,
  fallbackMs: number,
): number | null {
  if (cronConfig?.sessionRetention === false) {
    return null; // pruning disabled
  }
  const raw = cronConfig?.sessionRetention;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const ms = parseDurationMs(raw.trim(), { defaultUnit: "h" });
      // A zero retention ("0h") is a disable signal, not "prune everything":
      // cutoff would equal now and the next sweep would delete every cron run
      // session. Negative durations never get here (the parser rejects them);
      // the <= 0 check stays defensive.
      if (ms <= 0) {
        return null;
      }
      return ms;
    } catch {
      return fallbackMs;
    }
  }
  return fallbackMs;
}
