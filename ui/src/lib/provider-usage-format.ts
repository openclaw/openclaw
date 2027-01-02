import { durationUnitMs } from "../../../src/infra/format-time/duration-units.ts";
import type { UsageWindow } from "../../../src/infra/provider-usage.types.js";
import { formatDurationCompact } from "./format-duration.ts";
import { formatDateTimeMs, formatRelativeTimestamp } from "./reactive/format.ts";

export function resetText(window: Pick<UsageWindow, "resetAt">): {
  date?: string;
  relative?: string;
} {
  const remaining = (window.resetAt ?? 0) - Date.now();
  if (!window.resetAt || !Number.isFinite(window.resetAt) || remaining <= 0) {
    return {};
  }
  return {
    date: formatDateTimeMs(window.resetAt, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
    relative:
      remaining < durationUnitMs.day
        ? formatRelativeTimestamp(window.resetAt, { suffix: false })
        : remaining < durationUnitMs.week
          ? formatDurationCompact(remaining - (remaining % durationUnitMs.hour))
          : undefined,
  };
}

type ForecastWindow = Pick<UsageWindow, "usedPercent" | "resetAt" | "durationMs">;

function runsOutAt(
  window: ForecastWindow,
  observedAt: number | undefined,
  now: number,
): number | undefined {
  const { usedPercent, resetAt, durationMs } = window;
  if (!resetAt || !durationMs || !observedAt || !(usedPercent > 0) || usedPercent >= 100) {
    return undefined;
  }
  const elapsed = observedAt - (resetAt - durationMs);
  if (!(elapsed >= Math.max(durationUnitMs.hour, durationMs / 10)) || elapsed > durationMs) {
    return undefined;
  }
  const at = observedAt + ((100 - usedPercent) / usedPercent) * elapsed;
  return at > now && at < resetAt ? at : undefined;
}

export function runsOutText(
  window: ForecastWindow,
  observedAt: number | undefined,
  now = Date.now(),
): string | undefined {
  const at = runsOutAt(window, observedAt, now);
  if (at === undefined) {
    return undefined;
  }
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return formatDateTimeMs(at, {
    ...(sameDay
      ? {}
      : at - now < 6 * durationUnitMs.day
        ? { weekday: "short" }
        : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}
