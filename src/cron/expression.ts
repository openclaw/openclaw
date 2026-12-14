import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { Cron } from "croner";

export function resolveCronTimezone(tz?: string) {
  const trimmed = normalizeOptionalString(tz) ?? "";
  if (trimmed) {
    return trimmed;
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function isValidCronExpression(expr: string, timezone?: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) {
    return false;
  }
  try {
    void new Cron(trimmed, { timezone: resolveCronTimezone(timezone), catch: false });
    return true;
  } catch {
    return false;
  }
}
