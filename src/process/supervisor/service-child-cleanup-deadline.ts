import { performance } from "node:perf_hooks";
import {
  createStallTolerantGrace,
  GRACEFUL_CANCEL_TIMEOUT_MS,
  type StallTolerantGrace,
} from "./cancellation-policy.js";
import { getProcessCleanupBudget, type ProcessCleanupBudget } from "./cleanup-budget.js";

/** One deadline spans cancellation, receipt, native joins, and output drain. */
export function createServiceChildCleanupDeadline(params: {
  enabled: () => boolean;
  expire: () => void;
  force: (hard: boolean) => void;
}) {
  let deadline: number | undefined;
  let grace: StallTolerantGrace | undefined;
  let startedAt: number | undefined;
  let budget: ProcessCleanupBudget | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let expiryPoll: NodeJS.Immediate | undefined;
  let escalationTimer: NodeJS.Timeout | undefined;
  let escalationPoll: NodeJS.Immediate | undefined;
  let forceAt = Infinity;
  let phase: 0 | 1 | 2 = 0;
  const scheduleHard = () => {
    if (phase === 2 || !budget || deadline === undefined) {
      return;
    }
    phase = 2;
    escalationTimer = setTimeout(
      () => {
        escalationPoll = setImmediate(params.force, true);
      },
      Math.min(GRACEFUL_CANCEL_TIMEOUT_MS, Math.max(0, deadline - performance.now()) / 2),
    );
  };
  const scheduleForce = (delay: number) => {
    if (phase) {
      scheduleHard();
      return;
    }
    const at = performance.now() + delay;
    if (at >= forceAt) {
      return;
    }
    clearTimeout(escalationTimer);
    forceAt = at;
    escalationTimer = setTimeout(() => {
      phase = 1;
      scheduleHard();
      params.force(false);
    }, delay);
  };
  const clearExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    clearImmediate(expiryPoll);
    expiryPoll = undefined;
  };
  const begin = (shutdownBudget?: ProcessCleanupBudget) => {
    // Shutdown may adopt cleanup already started by a receipt. Accept that
    // owner once; repeated cancellation and EOF cannot renew either budget.
    if (!params.enabled() || (deadline !== undefined && (!shutdownBudget || budget))) {
      return;
    }
    clearExpiry();
    const now = performance.now();
    startedAt ??= now;
    budget = shutdownBudget;
    deadline = budget?.deadline ?? startedAt + GRACEFUL_CANCEL_TIMEOUT_MS;
    const remainingMs = budget ? Math.max(0, deadline - now) : GRACEFUL_CANCEL_TIMEOUT_MS;
    // The window is a stall tolerance, not a latency budget: if this expiry
    // timer fires late because the event loop was blocked (6161 ms observed
    // while plugins loaded, vs. ~50 ms normally) the block cannot be peer
    // progress, so the remaining window resumes from the moment control returns
    // instead of being spent inside a stall nobody could observe. This mirrors
    // the anchor's receipt join so a stalled Gateway cannot retire cleanup
    // early. A caller-owned shutdown budget stays authoritative and is never
    // renewed (see cleanup-budget.ts), so resumption is disabled for it.
    grace = createStallTolerantGrace({
      deadline,
      // Same monotonic clock as the rest of this module (performance.now).
      now: () => performance.now(),
      resumable: budget === undefined,
    });
    if (budget) {
      // Leave time to observe native exit after escalation on a short stop budget.
      scheduleForce(Math.min(GRACEFUL_CANCEL_TIMEOUT_MS, remainingMs / 2));
    }
    // A busy host can have native completion queued behind this timer.
    // Timers truncate fractional delays; round up so expiry cannot run early.
    const armExpiry = () => {
      const delayMs = grace!.remaining();
      if (delayMs <= 0) {
        expiryPoll = setImmediate(params.expire);
        return;
      }
      const armedAt = performance.now();
      expiryTimer = setTimeout(() => {
        // A late fire means the loop was stalled; resume the window and re-arm
        // rather than expiring inside a stall nobody could observe.
        if (grace!.creditTimer(armedAt, delayMs)) {
          armExpiry();
          return;
        }
        expiryPoll = setImmediate(params.expire);
      }, Math.ceil(delayMs));
    };
    armExpiry();
  };
  return {
    get at() {
      // Report the live grace deadline so callers that compare against it honor
      // a stall-resume rather than the original wall-clock instant.
      return grace?.deadline ?? deadline;
    },
    get startedAt() {
      return startedAt;
    },
    get budget() {
      return budget;
    },
    /**
     * Shutdown bound for lineage EOF after the group KILL. A descendant that left
     * the group keeps lineage open for its whole life, so the budget does not
     * extend this one join; budget expiry still caps it. Without a budget the
     * deadline is already this short.
     */
    get lineageWaitMs() {
      return budget ? GRACEFUL_CANCEL_TIMEOUT_MS : undefined;
    },
    begin,
    cancel(signal: "SIGTERM" | "SIGKILL", forceKillAfterDelay?: number) {
      if (signal === "SIGTERM" && forceKillAfterDelay !== undefined && params.enabled()) {
        scheduleForce(forceKillAfterDelay);
      }
      const shutdownBudget = getProcessCleanupBudget();
      if (shutdownBudget || signal === "SIGKILL") {
        begin(shutdownBudget);
      }
    },
    clear() {
      clearExpiry();
      clearTimeout(escalationTimer);
      escalationTimer = undefined;
      clearImmediate(escalationPoll);
      escalationPoll = undefined;
      forceAt = Infinity;
      phase = 0;
    },
  };
}

/** Bounded expiry report: pending joins in the message, owner identity in the cause. */
export function createCleanupExpiryError(
  pending: Record<string, boolean>,
  owner: Record<string, string | number | undefined>,
  diagnostics: { durationMs: number; escalationAfterMs?: number; signalError?: Error },
): Error {
  return new Error(
    "service child cleanup did not complete before its hard deadline; pending: " +
      JSON.stringify(pending),
    {
      // Stability bundles retain bounded Error messages, not arbitrary cause objects.
      // Keep owner attribution payload-free and the signaling failure in the error graph.
      cause: new Error(
        "service child cleanup owner: " +
          JSON.stringify({
            ...owner,
            durationMs: diagnostics.durationMs,
            escalationAfterMs: diagnostics.escalationAfterMs,
          }),
        { cause: diagnostics.signalError },
      ),
    },
  );
}
