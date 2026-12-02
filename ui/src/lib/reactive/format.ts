import * as format from "../format.ts";
import { getLocale } from "./i18n.ts";

// Existing formatters own formatting; Solid consumers also observe locale changes.
function withLocale<Args extends unknown[], Result>(
  formatter: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    getLocale();
    return formatter(...args);
  };
}

export const formatDateTimeMs = withLocale(format.formatDateTimeMs);
export const formatRelativeTimestamp = withLocale(format.formatRelativeTimestamp);
export const formatTimeMs = withLocale(format.formatTimeMs);
export const formatNumber = withLocale(format.formatNumber);
export const formatCost = withLocale(format.formatCost);
export const formatUsd = withLocale(format.formatUsd);
export const formatDateTimeRangeMs = withLocale(format.formatDateTimeRangeMs);
export const formatMs = withLocale(format.formatMs);

export function createMsFormatter(...args: Parameters<typeof format.createMsFormatter>) {
  const renderTimestamp = format.createMsFormatter(...args);
  return (ms?: number | null) => {
    getLocale();
    return renderTimestamp(ms);
  };
}
