import type { UsageWindow } from "../../../src/infra/provider-usage.types.js";
import { formatDateTimeMs, formatRelativeTimestamp } from "./reactive/format.ts";

export function resetText(window: Pick<UsageWindow, "resetAt">): {
  date?: string;
  relative?: string;
} {
  if (!window.resetAt || !Number.isFinite(window.resetAt) || window.resetAt <= Date.now()) {
    return {};
  }
  return {
    date: formatDateTimeMs(window.resetAt, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
    relative: formatRelativeTimestamp(window.resetAt),
  };
}
