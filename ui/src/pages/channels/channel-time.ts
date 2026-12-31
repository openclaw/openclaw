import { formatRelativeTimestamp } from "../../lib/format.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";

export function formatChannelAge(timestamp: number | null | undefined): string {
  readVisibleTime(60_000);
  return formatRelativeTimestamp(timestamp);
}
