export const DEFAULT_CRON_ENABLED = true;
export const DEFAULT_CRON_MAX_CONCURRENT_RUNS = 8;
export const MAX_CRON_CONCURRENT_RUNS = 16;
export const MAX_AUTOMATION_CHECKS = 32;
const DEFAULT_CRON_TRIGGER_MIN_INTERVAL_MS = 30_000;

export function resolveCronTriggerMinIntervalMs(): number {
  return DEFAULT_CRON_TRIGGER_MIN_INTERVAL_MS;
}
