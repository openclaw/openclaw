export const MAX_CRON_TIMER_DELAY_MS = 60_000;

export const MIN_REFIRE_GAP_MS = 2_000;

export function cronTimerWakeAtMs(dueAtMs: number, nowMs: number): number {
  return dueAtMs <= nowMs ? nowMs + MIN_REFIRE_GAP_MS : dueAtMs;
}

export const DEFAULT_MISSED_JOB_STAGGER_MS = 5_000;

export const DEFAULT_MAX_MISSED_JOBS_PER_RESTART = 5;

export const DEFAULT_STARTUP_DEFERRED_MISSED_AGENT_JOB_DELAY_MS = 2 * 60_000;
