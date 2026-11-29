import { monotonicNow } from "../../shared/monotonic-time.js";
import type { TerminationReason } from "./types.js";

// Every adapter must preserve the same graceful-cancel window before escalation.
export const GRACEFUL_CANCEL_TIMEOUT_MS = 5_000;

// Agent commands complete this long after root exit even if a descendant keeps the output open.
export const ROOT_EXIT_OUTPUT_GRACE_MS = 250;

export function isTimeoutReason(reason: TerminationReason) {
  return reason === "overall-timeout" || reason === "no-output-timeout";
}

/**
 * A re-armed timer that overshoots by less than this is ordinary scheduler
 * jitter (a few ms under load), not an event-loop stall; crediting that would
 * let an idle peer extend the window forever. The observed Gateway stall was
 * 6161 ms, so this slack is ~25x below the real signal while staying far above
 * timer drift.
 */
export const STALL_TOLERANT_MIN_OVERSHOOT_MS = 250;

/**
 * Hard ceiling on the *extra* wall clock the stall tolerance may grant on top
 * of the original window, counted in windows. `creditTimer` rewrites
 * `deadline` on every late fire, so an idle peer combined with a repeatedly
 * blocked event loop (each round at least `STALL_TOLERANT_MIN_OVERSHOOT_MS`)
 * would otherwise stretch the handshake without bound - the mirror image of the
 * defect this policy fixes. Three windows cover the observed 6161 ms Gateway
 * stall (a single block plus scheduling jitter) with margin, while a peer that
 * never produces its receipt still expires deterministically once the budget is
 * spent. A loop that is never late (an idle peer in a running loop) grants
 * nothing and is unaffected. The granted lateness is cumulative: once the sum
 * reaches this budget the deadline stops moving and the grace runs out
 * normally.
 */
export const STALL_TOLERANT_MAX_CREDITED_WINDOWS = 3;

/** Default credit budget for the default window, in milliseconds. */
export const STALL_TOLERANT_MAX_CREDITED_MS =
  STALL_TOLERANT_MAX_CREDITED_WINDOWS * GRACEFUL_CANCEL_TIMEOUT_MS;

/**
 * The graceful window is a **stall tolerance, not a latency budget**. It exists
 * so a cooperative peer can produce its receipt before the owner escalates; it
 * is not meant to bound steady-state latency. A stalled event loop makes that
 * deliberately cheap: the Gateway main thread was observed blocked for 6161 ms
 * while plugins loaded (plugin-load stall evidence, 2026-11-28T21:24:52Z),
 * during which the peer could not even read the closing frame, let alone
 * acknowledge it. A pure wall clock spends the whole budget inside such a stall
 * and then retires the handshake without a receipt, which the host must treat
 * as lost identity.
 *
 * So the deadline is bound to progress rather than to wall time: when a timer
 * armed for `delayMs` fires late, the loop was blocked and the block could not
 * have been peer progress, so the full remaining window resumes from the moment
 * control returns. A timer that fires on time is untouched, keeping the normal
 * path (observed ~50 ms) behaviourally identical to a plain wall clock. Raising
 * the raw number instead would only widen the window for an idle peer without
 * addressing the stall, which is why this is explicit here.
 */
export type StallTolerantGrace = {
  /** Absolute clock time (same clock as `now`) after which the grace expires. */
  readonly deadline: number;
  /** Current time on the same clock as `deadline`. */
  now(): number;
  /** Milliseconds left before the deadline; never negative. */
  remaining(at?: number): number;
  /**
   * Account for a timer armed at `armedAt` for `delayMs` that fired at
   * `firedAt`. Returns true when it ran late (the loop was stalled) and the
   * grace was resumed, so the caller must re-arm; false when the window
   * genuinely expired or the cumulative stall budget is spent.
   */
  creditTimer(armedAt: number, delayMs: number, firedAt?: number): boolean;
};

export function createStallTolerantGrace(
  options: {
    graceMs?: number;
    deadline?: number;
    now?: () => number;
    /** When false the stall-resume is disabled (e.g. caller-owned budget). */
    resumable?: boolean;
    /**
     * Total lateness this grace may grant before it stops resuming. Defaults to
     * `STALL_TOLERANT_MAX_CREDITED_WINDOWS` full windows of the effective
     * `graceMs`, so a shortened test window scales with it.
     */
    maxCreditedMs?: number;
  } = {},
): StallTolerantGrace {
  // The supervisor's deadline clock is monotonic (src/shared/monotonic-time.ts),
  // so `deadline - now()` stays consistent with every call site that passes one.
  const now = options.now ?? monotonicNow;
  const graceMs = options.graceMs ?? GRACEFUL_CANCEL_TIMEOUT_MS;
  const resumable = options.resumable ?? true;
  const maxCreditedMs = options.maxCreditedMs ?? STALL_TOLERANT_MAX_CREDITED_WINDOWS * graceMs;
  let deadline = options.deadline ?? now() + graceMs;
  let creditedMs = 0;
  return {
    get deadline() {
      return deadline;
    },
    now,
    remaining(at = now()) {
      return Math.max(0, deadline - at);
    },
    creditTimer(armedAt, delayMs, firedAt = now()) {
      const latenessMs = firedAt - (armedAt + delayMs);
      if (!resumable || latenessMs < STALL_TOLERANT_MIN_OVERSHOOT_MS) {
        return false;
      }
      // Hard ceiling: the granted lateness accumulates, so a repeatedly stalled
      // loop with an idle peer cannot extend the handshake without bound. The
      // deadline only advances by the lateness actually granted.
      if (creditedMs + latenessMs > maxCreditedMs) {
        return false;
      }
      creditedMs += latenessMs;
      // Resume the full remaining window from the resume point; the stalled
      // interval cannot count as peer progress.
      deadline = firedAt + delayMs;
      return true;
    },
  };
}

/**
 * Await the `settled` condition until it resolves or the grace genuinely
 * expires. A timer that fires late (the loop was blocked) is credited and the
 * join retried, so only inactivity inside a running loop can expire the
 * window - capped by the grace's stall budget (see
 * `STALL_TOLERANT_MAX_CREDITED_WINDOWS`), after which the window runs out like
 * any other. Returns the settled value; false when the grace expired first.
 */
export async function awaitSettledWithinGrace(
  grace: StallTolerantGrace,
  settled: Promise<boolean>,
): Promise<boolean> {
  while (grace.remaining() > 0) {
    const armedAt = grace.now();
    const waitMs = grace.remaining();
    let firedTimer = false;
    const outcome = await Promise.race([
      settled,
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => {
          firedTimer = true;
          resolve(false);
        }, waitMs);
        timer.unref?.();
      }),
    ]);
    if (!firedTimer) {
      return outcome;
    }
    grace.creditTimer(armedAt, waitMs);
  }
  return false;
}
