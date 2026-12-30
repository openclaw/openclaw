import { bucketRelativeTimeMs } from "@openclaw/normalization-core";

export function formatTimeAgo(
  durationMs: number | null | undefined,
  options?: {
    suffix?: boolean;
    fallback?: string;
  },
): string {
  const suffix = options?.suffix !== false;
  const fallback = options?.fallback ?? "unknown";

  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) {
    return fallback;
  }

  const minutes = Math.round(durationMs / 60_000);

  if (minutes < 1) {
    return suffix ? "just now" : `${Math.round(durationMs / 1000)}s`;
  }
  const { value, unit } = bucketRelativeTimeMs(durationMs);
  const label = unit === "second" ? `${minutes}m` : `${value}${unit[0]}`;
  return suffix ? `${label} ago` : label;
}

export function formatRelativeTimestamp(timestampMs: number | null | undefined): string {
  if (timestampMs == null || !Number.isFinite(timestampMs)) {
    return "";
  }

  const diff = Date.now() - timestampMs;
  const absDiff = Math.abs(diff);
  const isPast = diff >= 0;

  const { value, unit } = bucketRelativeTimeMs(absDiff);
  if (unit === "second") {
    return isPast ? "just now" : "in <1m";
  }
  const relative = isPast ? `${value}${unit[0]} ago` : `in ${value}${unit[0]}`;
  if (unit !== "day" || value <= 7) {
    return relative;
  }

  try {
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
    }).format(new Date(timestampMs));
  } catch {
    return relative;
  }
}
