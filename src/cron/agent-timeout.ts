export const CRON_AGENT_SETUP_WATCHDOG_MS = 60_000;
export const CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS = 60_000;
export const MIN_CRON_AGENT_TIMEOUT_SECONDS = Math.ceil(
  (CRON_AGENT_SETUP_WATCHDOG_MS + CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS) / 1_000,
);

export function assertCronAgentTimeout(kind: unknown, timeoutSeconds: unknown): void {
  if (
    kind === "agentTurn" &&
    typeof timeoutSeconds === "number" &&
    timeoutSeconds < MIN_CRON_AGENT_TIMEOUT_SECONDS
  ) {
    throw new RangeError(
      `agentTurn payload.timeoutSeconds must be at least ${MIN_CRON_AGENT_TIMEOUT_SECONDS} seconds. Omit the override to use the default on creation or preserve the saved timeout on edit.`,
    );
  }
}
