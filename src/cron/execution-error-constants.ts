export const STARTUP_INTERRUPTED_ERROR = "cron: job interrupted by gateway restart";
export const CRON_QUEUED_JOB_REMOVED = "cron: queued job was removed";
export const CRON_QUEUED_JOB_RESCHEDULED = "cron: queued job was rescheduled";
export const CRON_JOB_EXECUTION_TIMEOUT_ERROR = "cron: job execution timed out";
export const CRON_SETUP_TIMEOUT_ERROR = "cron: agent setup timed out before runner start";
export const CRON_PRE_EXECUTION_TIMEOUT_ERROR = "cron: agent run stalled before execution start";

export const CRON_REPLACEMENT_EDITED = "Cron job edited while waiting for Gateway reload.";
export const CRON_REPLACEMENT_TIMEOUT = "cron: Gateway runtime replacement timed out";

const CRON_TIMEOUT_ERROR_PREFIXES = [
  CRON_REPLACEMENT_TIMEOUT,
  CRON_JOB_EXECUTION_TIMEOUT_ERROR,
  CRON_SETUP_TIMEOUT_ERROR,
  CRON_PRE_EXECUTION_TIMEOUT_ERROR,
  "cron: isolated agent setup timed out before runner start",
  "cron: isolated agent run stalled before execution start",
] as const;

export function isCronTimeoutErrorText(error: unknown): error is string {
  return (
    typeof error === "string" &&
    CRON_TIMEOUT_ERROR_PREFIXES.some((prefix) => error === prefix || error.startsWith(`${prefix} `))
  );
}
