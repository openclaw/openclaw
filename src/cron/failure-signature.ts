/** Picks the stable cause that identifies a cron failure incident across runs. */
import type { FailoverReason } from "../agents/failover/signal.js";
import type { CronFailureNotificationDetail } from "./types.js";

type GenericCronErrorReason = "unknown" | "unclassified" | "no_error_details";
type SpecificCronErrorReason = Exclude<FailoverReason, GenericCronErrorReason>;

const GENERIC_ERROR_REASONS = new Set<FailoverReason>([
  "unknown",
  "unclassified",
  "no_error_details",
]);

const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi;
// Only values labelled as per-run metadata are volatile; a bare id may name a stable resource.
const KEYED_RUN_ID_PATTERN =
  /\b(pid|cid|req|request[_-]?id|run[_-]?id|trace[_-]?id|attempt)(?:\s*[=:]\s*|\s+)(?:\d+|[0-9a-f-]{8,})\b/gi;
const ELAPSED_DURATION_PATTERN =
  /\b(after|in|for|took|elapsed|waited)\s+\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi;

/** True when `errorReason` names a specific cause rather than a generic fallback. */
export function isSpecificCronErrorReason(
  errorReason: FailoverReason | undefined,
): errorReason is SpecificCronErrorReason {
  return errorReason !== undefined && !GENERIC_ERROR_REASONS.has(errorReason);
}

function normalizeErrorText(error: string | undefined): string | undefined {
  const normalized = error
    ?.replace(ISO_TIMESTAMP_PATTERN, "<ts>")
    .replace(KEYED_RUN_ID_PATTERN, (_match, key: string) => `${key.toLowerCase()}=<id>`)
    .replace(ELAPSED_DURATION_PATTERN, (_match, prefix: string) => `${prefix.toLowerCase()} <dur>`)
    .replace(/\s+/g, " ")
    .trim();
  return normalized || undefined;
}

/**
 * A specific classified reason wins; a generic one yields to the producer's detail, then to the
 * error text with per-run timestamps, labelled ids and elapsed durations replaced.
 */
export function normalizeCronFailureSignatureCause(params: {
  error?: string;
  errorReason?: FailoverReason;
  failureNotificationDetail?: CronFailureNotificationDetail;
}): CronFailureNotificationDetail | string | undefined {
  if (isSpecificCronErrorReason(params.errorReason)) {
    return params.errorReason;
  }
  return params.failureNotificationDetail ?? normalizeErrorText(params.error) ?? params.errorReason;
}
