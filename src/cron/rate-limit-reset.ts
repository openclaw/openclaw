import { isFailoverError } from "../agents/failover/error.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../agents/model-fallback.types.js";

export function resolveCronRateLimitResetAt(error: unknown): number | undefined {
  if (!isFailoverError(error)) {
    return undefined;
  }
  const attempts = error.attempts?.length ? error.attempts : [error];
  const resets = attempts
    .filter((attempt) => attempts.length === 1 || attempt.code !== MODEL_FALLBACK_SKIPPED_CODE)
    .map((attempt) => (attempt.reason === "rate_limit" ? attempt.rateLimitResetAt : undefined));
  const resetAt =
    resets.length > 0 && resets.every((value): value is number => value !== undefined)
      ? Math.min(...resets)
      : undefined;
  return Number.isFinite(resetAt) ? resetAt : undefined;
}
