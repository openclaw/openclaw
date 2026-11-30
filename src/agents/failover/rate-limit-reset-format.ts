// Shared absolute/relative reset-time formatting for rate-limit reply copy.

export function formatRateLimitResetTimes(params: {
  resetAt: number;
  remainingMs: number;
  unit: "day" | "hour" | "minute";
  divisor: number;
  locale?: string;
  timeZone?: string;
}): { absolute: string; relative: string } {
  const { resetAt, remainingMs, unit, divisor } = params;
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: params.timeZone,
  };
  try {
    return {
      absolute: new Intl.DateTimeFormat(params.locale, options).format(resetAt),
      relative: new Intl.RelativeTimeFormat(params.locale).format(
        Math.ceil(remainingMs / divisor),
        unit,
      ),
    };
  } catch {
    // Invalid saved display preferences must not hide the provider's reset.
    return {
      absolute: new Date(resetAt).toISOString(),
      relative: new Intl.RelativeTimeFormat("en").format(Math.ceil(remainingMs / divisor), unit),
    };
  }
}

/** The line appended to rate-limit reply copy when an automatic resume was scheduled. */
export function renderRateLimitResumeNotice(params: {
  resumeAtMs: number;
  locale?: string;
  timeZone?: string;
  nowMs?: number;
}): string {
  const remainingMs = Math.max(0, params.resumeAtMs - (params.nowMs ?? Date.now()));
  return `Resuming automatically at ${
    formatRateLimitResetTimes({
      resetAt: params.resumeAtMs,
      remainingMs,
      unit: "minute",
      divisor: 60_000,
      locale: params.locale,
      timeZone: params.timeZone,
    }).absolute
  }.`;
}

/** Parent-facing line for a subagent parked until its automatic rate-limit resume. */
export function renderSubagentRateLimitPauseNotice(params: {
  resumeAtMs: number;
  locale?: string;
  timeZone?: string;
  nowMs?: number;
}): string {
  const remainingMs = Math.max(0, params.resumeAtMs - (params.nowMs ?? Date.now()));
  const at = formatRateLimitResetTimes({
    resetAt: params.resumeAtMs,
    remainingMs,
    unit: "minute",
    divisor: 60_000,
    locale: params.locale,
    timeZone: params.timeZone,
  }).absolute;
  return `Worker paused on rate limit, resuming at ${at}.`;
}
