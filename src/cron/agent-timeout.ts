/** Active startup budgets; explicit lane-capacity waits pause the scheduler clock. */
export const CRON_AGENT_SETUP_WATCHDOG_MS = 60_000;
export const CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS = 60_000;
export const MIN_CRON_AGENT_TIMEOUT_SECONDS = Math.ceil(
  (CRON_AGENT_SETUP_WATCHDOG_MS + CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS) / 1_000,
);
