import { performance } from "node:perf_hooks";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import { getProcessCleanupBudget, type ProcessCleanupBudget } from "./cleanup-budget.js";

/** One deadline spans cancellation, receipt, native joins, and output drain. */
export function createServiceChildCleanupDeadline(params: {
  enabled: () => boolean;
  expire: () => void;
  force: () => void;
  forceHard?: () => void;
}) {
  let deadline: number | undefined;
  let startedAt: number | undefined;
  let budget: ProcessCleanupBudget | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let expiryPoll: NodeJS.Immediate | undefined;
  let escalationTimer: NodeJS.Timeout | undefined;
  let hardTimer: NodeJS.Timeout | undefined;
  let hardPoll: NodeJS.Immediate | undefined;
  const clear = () => {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    clearImmediate(expiryPoll);
    expiryPoll = undefined;
    clearTimeout(escalationTimer);
    escalationTimer = undefined;
    clearTimeout(hardTimer);
    hardTimer = undefined;
    clearImmediate(hardPoll);
    hardPoll = undefined;
  };
  const begin = (shutdownBudget?: ProcessCleanupBudget) => {
    // Shutdown may adopt cleanup already started by a receipt. Accept that
    // owner once; repeated cancellation and EOF cannot renew either budget.
    if (!params.enabled() || (deadline !== undefined && (!shutdownBudget || budget))) {
      return;
    }
    clear();
    const now = performance.now();
    startedAt ??= now;
    budget = shutdownBudget;
    deadline = budget?.deadline ?? startedAt + GRACEFUL_CANCEL_TIMEOUT_MS;
    const remainingMs = budget ? Math.max(0, deadline - now) : GRACEFUL_CANCEL_TIMEOUT_MS;
    if (budget) {
      // Leave time to observe native exit after escalation on a short stop budget.
      const forceHard = params.forceHard;
      escalationTimer = setTimeout(
        () => {
          if (forceHard && deadline !== undefined) {
            const untilExpiry = Math.max(0, deadline - performance.now());
            if (untilExpiry > 0) {
              hardTimer = setTimeout(
                () => {
                  hardPoll = setImmediate(() => {
                    if (
                      deadline !== undefined &&
                      performance.now() < deadline &&
                      params.enabled()
                    ) {
                      forceHard();
                    }
                  });
                },
                Math.min(GRACEFUL_CANCEL_TIMEOUT_MS, untilExpiry / 2),
              );
            }
          }
          params.force();
        },
        Math.min(GRACEFUL_CANCEL_TIMEOUT_MS, remainingMs / 2),
      );
    }
    // A busy host can have native completion queued behind this timer.
    // Timers truncate fractional delays; round up so expiry cannot run early.
    expiryTimer = setTimeout(() => {
      expiryPoll = setImmediate(params.expire);
    }, Math.ceil(remainingMs));
  };
  return {
    get at() {
      return deadline;
    },
    get startedAt() {
      return startedAt;
    },
    get budget() {
      return budget;
    },
    begin,
    cancel(signal: "SIGTERM" | "SIGKILL") {
      const shutdownBudget = getProcessCleanupBudget();
      if (shutdownBudget || signal === "SIGKILL") {
        begin(shutdownBudget);
      }
    },
    clear,
  };
}

/** Bounded expiry report: pending joins in the message, owner identity in the cause. */
export function createCleanupExpiryError(
  pending: Record<string, boolean>,
  owner: Record<string, string | number | undefined>,
  diagnostics: { durationMs: number; escalationAfterMs?: number; signalError?: Error },
): Error {
  // Keep the bounded cause message while restoring live diagnostic fields.
  const cause = new Error(
    "service child cleanup owner: " +
      JSON.stringify({
        ...owner,
        durationMs: diagnostics.durationMs,
        escalationAfterMs: diagnostics.escalationAfterMs,
      }),
    { cause: diagnostics.signalError },
  );
  Object.defineProperties(cause, {
    durationMs: { value: diagnostics.durationMs },
    escalationAfterMs: { value: diagnostics.escalationAfterMs },
    signalError: { value: diagnostics.signalError },
  });
  return new Error(
    "service child cleanup did not complete before its hard deadline; pending: " +
      JSON.stringify(pending),
    { cause },
  );
}
