import { readSenderArrival, resolveUserTimezone } from "../../agents/date-time.js";
import type { OpenClawConfig } from "../../config/types.js";
import { formatZonedTimestamp } from "../../infra/format-time/format-datetime.ts";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";

const CRON_TIME_MARKER = "Current time: ";

const TIMESTAMP_ENVELOPE_PATTERN = /^\[.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/;

interface TimestampInjectionOptions {
  timezone?: string;
  now?: Date;
}

export function buildTimestampPrefix(
  date: Date,
  opts?: Pick<TimestampInjectionOptions, "timezone">,
): string | undefined {
  const formatted = formatZonedTimestamp(date, {
    timeZone: opts?.timezone ?? "UTC",
    displayWeekday: true,
  });
  return formatted ? `[${formatted}] ` : undefined;
}

export function injectTimestamp(message: string, opts?: TimestampInjectionOptions): string {
  if (
    !message.trim() ||
    TIMESTAMP_ENVELOPE_PATTERN.test(message) ||
    message.includes(CRON_TIME_MARKER)
  ) {
    return message;
  }

  const prefix = buildTimestampPrefix(opts?.now ?? new Date(), opts);
  return prefix ? `${prefix}${message}` : message;
}

export function timestampOptsFromConfig(
  cfg: OpenClawConfig,
  userMessage?: PersistedUserTurnMessage,
): TimestampInjectionOptions {
  const arrival = readSenderArrival(userMessage);
  if (arrival) {
    return { timezone: arrival.timezone, now: new Date(arrival.timestamp) };
  }
  return {
    timezone: resolveUserTimezone(cfg.agents?.defaults?.userTimezone),
  };
}
