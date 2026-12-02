/** Format Codex reset times and interpret native retry instructions. */
import { resolveExpiresAtMsFromDurationMs } from "openclaw/plugin-sdk/number-runtime";

const ONE_SECOND_MS = 1000;
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

export function formatCalendarResetTime(resetsAtMs: number, nowMs: number): string {
  const resetDate = new Date(resetsAtMs);
  const resetParts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(resetDate.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).formatToParts(resetDate);
  const part = (type: Intl.DateTimeFormatPartTypes): string | undefined =>
    resetParts.find((entry) => entry.type === type)?.value;
  const dateParts = [part("month"), part("day"), part("year")].filter(Boolean);
  const day =
    dateParts.length > 1 ? `${dateParts[0]} ${dateParts.slice(1).join(", ")}` : dateParts[0];
  const time = [part("hour"), part("minute")].filter(Boolean).join(":");
  const dayPeriod = part("dayPeriod");
  const timeZone = part("timeZoneName");
  return [day, "at", [time, dayPeriod, timeZone].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(" ");
}

export function formatRelativeDuration(durationMs: number): string {
  const safeMs = Math.max(1_000, durationMs);
  if (safeMs < ONE_MINUTE_MS) {
    return `${Math.ceil(safeMs / 1000)} seconds`;
  }
  const [unitMs, unit] =
    safeMs < ONE_HOUR_MS
      ? ([ONE_MINUTE_MS, "minute"] as const)
      : safeMs < ONE_DAY_MS
        ? ([ONE_HOUR_MS, "hour"] as const)
        : ([ONE_DAY_MS, "day"] as const);
  const count = Math.ceil(safeMs / unitMs);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function formatResetDuration(resetsAtMs: number, nowMs: number): string {
  const durationMs =
    Math.round(Math.max(ONE_SECOND_MS, resetsAtMs - nowMs) / ONE_SECOND_MS) * ONE_SECOND_MS;
  const days = Math.floor(durationMs / ONE_DAY_MS);
  const hours = Math.floor((durationMs % ONE_DAY_MS) / ONE_HOUR_MS);
  const minutes = Math.floor((durationMs % ONE_HOUR_MS) / ONE_MINUTE_MS);
  const seconds = Math.floor((durationMs % ONE_MINUTE_MS) / ONE_SECOND_MS);
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

const RETRY_UNIT_MS = new Map([
  ["second", ONE_SECOND_MS],
  ["minute", ONE_MINUTE_MS],
  ["hour", ONE_HOUR_MS],
  ["day", ONE_DAY_MS],
  ["week", 7 * ONE_DAY_MS],
]);

export function readCodexUsageRetry(
  message: string | undefined,
  nowMs: number,
  windowReset: number | undefined,
): { hint: string; atMs?: number } | undefined {
  const match = message?.match(
    /\btry again (at (?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}(?:st|nd|rd|th)?, \d{4} )?\d{1,2}:\d{2} [AP]M|in (\d+(?:\.\d+)?) (second|minute|hour|day|week)s?|tomorrow)[.!]?$/iu,
  );
  if (!match?.[1]) {
    return undefined;
  }
  const hint = match[1];
  const unitMs = RETRY_UNIT_MS.get(match[3]?.toLowerCase() ?? "");
  if (unitMs !== undefined) {
    const delay = Number(match[2]) * unitMs;
    return { hint, atMs: resolveExpiresAtMsFromDurationMs(Math.ceil(delay), { nowMs }) };
  }
  // Native clock times are in the app-server's local zone and omit seconds.
  // Only attach an absolute deadline if the matching epoch confirms that minute.
  if (windowReset !== undefined && /^at /iu.test(hint)) {
    const clock = hint.slice(3).replace(/(\d)(?:st|nd|rd|th)\b/iu, "$1");
    const local = /^\d/u.test(clock) ? `${new Date(nowMs).toDateString()} ${clock}` : clock;
    if (Math.floor(Date.parse(local) / ONE_MINUTE_MS) === Math.floor(windowReset / ONE_MINUTE_MS)) {
      return { hint, atMs: windowReset };
    }
  }
  return { hint };
}
