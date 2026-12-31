import { performance } from "node:perf_hooks";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import { getProcessCleanupBudget, type ProcessCleanupBudget } from "./cleanup-budget.js";

export function createServiceChildCleanupDeadline(params: {
  enabled: () => boolean;
  expire: () => void;
  force: (hard: boolean) => void;
}) {
  let deadline: number | undefined;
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
    if (!params.enabled() || (deadline !== undefined && (!shutdownBudget || budget))) {
      return;
    }
    clearExpiry();
    const now = performance.now();
    startedAt ??= now;
    budget = shutdownBudget;
    deadline = budget?.deadline ?? startedAt + GRACEFUL_CANCEL_TIMEOUT_MS;
    const remainingMs = budget ? Math.max(0, deadline - now) : GRACEFUL_CANCEL_TIMEOUT_MS;
    if (budget) {
      // Only a Gateway shutdown budget arms the in-window soft/hard escalation.
      // The ordinary no-budget deadline must keep main's behaviour: a single
      // expiry callback at the full window, so a late closing receipt (e.g. at
      // 4s of 5s) still settles. Expiry-side group escalation is handled by the
      // relay host's bounded extinction join, not by early timers.
      scheduleForce(Math.min(GRACEFUL_CANCEL_TIMEOUT_MS, remainingMs / 2));
    }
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

export function createCleanupExpiryError(
  pending: Record<string, boolean>,
  owner: Record<string, string | number | undefined>,
  diagnostics: { durationMs: number; escalationAfterMs?: number; signalError?: Error },
): Error {
  return new Error(
    "service child cleanup did not complete before its hard deadline; pending: " +
      JSON.stringify(pending),
    {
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
