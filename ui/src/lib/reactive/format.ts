import * as format from "../format.ts";
import { getLocale } from "./i18n.ts";

function trackLocale<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    getLocale();
    return fn(...args);
  };
}

export const formatDateTimeMs = trackLocale(format.formatDateTimeMs);
export const formatRelativeTimestamp = trackLocale(format.formatRelativeTimestamp);
export const formatTimeMs = trackLocale(format.formatTimeMs);
export const formatNumber = trackLocale(format.formatNumber);
export const formatCost = trackLocale(format.formatCost);
export const formatUsd = trackLocale(format.formatUsd);
export const formatDateTimeRangeMs = trackLocale(format.formatDateTimeRangeMs);
export const formatMs = trackLocale(format.formatMs);

export function createMsFormatter(...args: Parameters<typeof format.createMsFormatter>) {
  return trackLocale(format.createMsFormatter(...args));
}
