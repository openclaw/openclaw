import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { monotonicNow } from "../shared/monotonic-time.js";

export function createFixedWindowBudget(params: {
  maxRequests: number;
  windowMs: number;
  now?: () => number;
}) {
  const maxRequests = resolveIntegerOption(params.maxRequests, 1, { min: 1 });
  const windowMs = resolveIntegerOption(params.windowMs, 1, { min: 1 });
  const now = params.now ?? monotonicNow;

  let count = 0;
  let windowStartMs: number | undefined;

  return {
    consume() {
      const nowMs = now();
      if (windowStartMs === undefined || nowMs - windowStartMs >= windowMs) {
        windowStartMs = nowMs;
        count = 0;
      }
      if (count >= maxRequests) {
        return {
          allowed: false,
          retryAfterMs: Math.max(0, windowStartMs + windowMs - nowMs),
        };
      }
      count += 1;
      return {
        allowed: true,
        retryAfterMs: 0,
      };
    },
  };
}
