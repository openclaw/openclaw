import { parseRetryAfterHttpDateMs } from "../../packages/ai/src/internal/retry-after.js";
import {
  asFiniteNumberInRange,
  parseStrictNonNegativeInteger,
} from "../../packages/normalization-core/src/number-coercion.js";

export {
  parseGoogleRetryDelaySeconds,
  parseRetryAfterHeadersTiming,
  parseRetryAfterTextSeconds,
  RETRY_AFTER_TEXT_RE,
} from "../../packages/ai/src/internal/retry-after.js";

const RETRY_AFTER_HEADER_DELAY_RE = /^\d+$/;
const MAX_SAFE_RETRY_AFTER_SECONDS = Number.MAX_SAFE_INTEGER / 1000;

export function parseRetryAfterHeaderSeconds(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (RETRY_AFTER_HEADER_DELAY_RE.test(trimmed)) {
    return asFiniteNumberInRange(parseStrictNonNegativeInteger(trimmed), {
      min: 0,
      max: MAX_SAFE_RETRY_AFTER_SECONDS,
    });
  }
  if (!Number.isFinite(now)) {
    return undefined;
  }
  const retryAt = parseRetryAfterHttpDateMs(trimmed, now);
  return retryAt === undefined ? undefined : Math.max(0, (retryAt - now) / 1000);
}
