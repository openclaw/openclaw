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
