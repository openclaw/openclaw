let memoryDayFormatter: { timezone: string; formatter: Intl.DateTimeFormat } | undefined;

/** Format a daily-note date in the configured timezone, falling back to the host-local day. */
export function formatMemoryCalendarDay(epochMs: number, timezone?: string): string {
  const date = new Date(epochMs);
  if (timezone) {
    try {
      // Cache only explicit timezones so host-local fallback follows timezone changes.
      if (memoryDayFormatter?.timezone !== timezone) {
        memoryDayFormatter = {
          timezone,
          formatter: new Intl.DateTimeFormat("en-CA", {
            timeZone: timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }),
        };
      }
      const parts = memoryDayFormatter.formatter.formatToParts(date);
      const values = new Map(parts.map((part) => [part.type, part.value]));
      return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
    } catch {
      // Fall back to host-local day for invalid or unsupported timezones.
    }
  }
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
