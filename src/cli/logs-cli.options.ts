import { parseOptionalPositiveInteger } from "./parse-positive-integer.js";

export const LOGS_MAX_LIMIT = 5000;
export const LOGS_MAX_BYTES = 1_000_000;

export function parseLogsPositiveInt(value: unknown, fallback: number, flag: string): number {
  return parseOptionalPositiveInteger(value, flag, ".") ?? fallback;
}

export function resolveLogsRequestLimits(opts: { limit?: unknown; maxBytes?: unknown }) {
  const limit = Math.min(parseLogsPositiveInt(opts.limit, 200, "--limit"), LOGS_MAX_LIMIT);
  const maxBytes = Math.min(
    parseLogsPositiveInt(opts.maxBytes, 250_000, "--max-bytes"),
    LOGS_MAX_BYTES,
  );
  const adjustableLimits = [
    limit < LOGS_MAX_LIMIT && "--limit",
    maxBytes < LOGS_MAX_BYTES && "--max-bytes",
  ]
    .filter(Boolean)
    .join(" or ");
  const truncationNotice = adjustableLimits
    ? `Log tail truncated (increase ${adjustableLimits}).`
    : "Log tail truncated at the maximum line and byte limits.";
  return { limit, maxBytes, truncationNotice };
}
