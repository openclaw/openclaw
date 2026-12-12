import { clearSessionGoalWait, getSessionGoal } from "../../config/sessions/goals.js";
import type { SessionGoal, SessionGoalWait } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
// Explicit, durable goal waits (opt-in `goal_wait`): the wait-aware prompt, the
// one in-process timer per session, and the idempotent reconciliation pass.
//
// Ownership is deliberately narrow. The goal store owns the persistent wait
// state; this module owns `is it pending / is it due / how do we wake`; the
// follow-up queue keeps custody of every automatic turn (the wake goes through
// the session-event dispatch, which is the existing owner of starting a turn in
// a session). There is no second scheduler and no second queue.
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const log = createSubsystemLogger("auto-reply/goal-wait");

/** Message in the wake prompt that names the deliberate wait and its budget. */
export const GOAL_WAIT_WAKE_MARKER = "You waited on purpose via goal_wait";
/** Message used when the wait budget forced the loop to continue instead. */
export const GOAL_WAIT_BUDGET_MARKER = "make progress, do not wait";

/** True while the goal is active and its wait has not expired. */
export function isGoalWaitPending(goal: SessionGoal | undefined, now: number): boolean {
  return Boolean(goal?.status === "active" && goal.wait && goal.wait.untilMs > now);
}

/** The expired wait of an active goal, when one is due for its single wake. */
export function resolveDueGoalWait(
  goal: SessionGoal | undefined,
  now: number,
): SessionGoalWait | undefined {
  return goal?.status === "active" && goal.wait && goal.wait.untilMs <= now ? goal.wait : undefined;
}

/**
 * The one wait-aware continuation prompt. The objective is echoed verbatim; the
 * wait is named so the resumed turn cannot mistake it for a stall.
 */
export function buildGoalWaitWakePrompt(params: {
  goal: SessionGoal;
  wait: SessionGoalWait;
  budgetExhausted?: boolean;
}): string {
  const expected = params.wait.expect ? `; expected: ${params.wait.expect}` : "";
  return [
    `Advance the active goal: ${params.goal.objective}`,
    `${GOAL_WAIT_WAKE_MARKER} (reason: ${params.wait.reason}${expected}); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted.`,
    params.budgetExhausted ? `The wait budget is spent: ${GOAL_WAIT_BUDGET_MARKER}.` : "",
    "Verify the entire objective before marking the goal complete.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * True only when automation stopped because the wait budget itself ran out. A
 * different attention kind (continuation budget, verification attempts) must not
 * tell the model that its wait budget is spent.
 */
export function isWaitBudgetExhausted(goal: SessionGoal | undefined): boolean {
  return goal?.attention?.reason === "wait-budget";
}

type GoalWaitTimerHandle = ReturnType<typeof setTimeout> & { unref?: () => void };
type GoalWaitTimer = { sessionKey: string; untilMs: number; handle: GoalWaitTimerHandle };

const timers = resolveGlobalSingleton(
  Symbol.for("openclaw.goalWaitTimers"),
  () => new Map<string, GoalWaitTimer>(),
  (current) => {
    for (const entry of current.values()) {
      clearTimeout(entry.handle);
    }
    current.clear();
  },
);

/**
 * Arms (or re-arms) the single in-process timer for a session's earliest due
 * wait. Timers are best-effort and process-local by design: the persisted wait
 * plus the reconciliation pass is the durable anchor, so a lost timer only
 * delays the wake until the next reconciliation.
 */
export function armGoalWaitTimer(params: {
  sessionKey: string;
  untilMs: number;
  fire: () => void;
}): void {
  cancelGoalWaitTimer(params.sessionKey);
  const delay = Math.max(0, Math.min(params.untilMs - Date.now(), 2_147_483_647));
  const handle = setTimeout(() => {
    timers.delete(params.sessionKey);
    try {
      params.fire();
    } catch (error) {
      log.warn("goal wait timer fired into an error", {
        sessionKey: params.sessionKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, delay);
  // A pending timer must never hold the process open on its own.
  handle.unref?.();
  timers.set(params.sessionKey, { sessionKey: params.sessionKey, untilMs: params.untilMs, handle });
}

export function cancelGoalWaitTimer(sessionKey: string): boolean {
  const existing = timers.get(sessionKey);
  if (!existing) {
    return false;
  }
  clearTimeout(existing.handle);
  timers.delete(sessionKey);
  return true;
}

/** Test/observation helper: the armed deadline for a session, if any. */
export function peekGoalWaitTimer(sessionKey: string): number | undefined {
  return timers.get(sessionKey)?.untilMs;
}

export function disposeGoalWaitTimers(): void {
  for (const entry of timers.values()) {
    clearTimeout(entry.handle);
  }
  timers.clear();
}

/**
 * Arms the process-local timer for a freshly stored wait. Its only job is to run
 * the reconciliation pass at the deadline; the persisted wait remains the anchor,
 * so a lost timer (restart, sleep) is repaired by the next reconciliation.
 */
export function armGoalWaitForSession(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  untilMs: number;
}): void {
  armGoalWaitTimer({
    sessionKey: params.sessionKey,
    untilMs: params.untilMs,
    fire: () => {
      void reconcileGoalWait({
        sessionKey: params.sessionKey,
        ...(params.storePath ? { storePath: params.storePath } : {}),
        enabled: true,
        wake: (input) => wakeGoalWait(input, params.agentId, params.sessionKey),
      });
    },
  });
}

/** The wake hook shared by the timer and the reconciliation pass. */
export async function wakeGoalWait(
  input: { goal: SessionGoal; wait: SessionGoalWait },
  agentId: string,
  sessionKey: string,
): Promise<void> {
  const prompt = buildGoalWaitWakePrompt({
    goal: input.goal,
    wait: input.wait,
    budgetExhausted: isWaitBudgetExhausted(input.goal),
  });
  const woke = await wakeGoalWaitThroughSessionEvent({ agentId, sessionKey, prompt });
  if (!woke) {
    // A wait that can be neither persisted nor woken must fail loudly upstream;
    // here the diagnosis is the trace, the caller reports the failure.
    log.warn("goal wait wake could not be armed", { sessionKey });
  }
}

export type GoalWaitReconcileOutcome = "inert" | "none" | "waiting" | "woke";

/**
 * Reconciles one session's persisted wait. Idempotent by construction: the wake
 * is gated on a conditional clear bound to the exact observed wait, so a restart
 * that re-reads the store finds no wait on the second pass and cannot double-wake.
 *
 * `enabled` is the global switch: with it off a stored wait is inert (no
 * suppression and no wake), exactly like a goal that predates the feature.
 */
export async function reconcileGoalWait(params: {
  sessionKey: string;
  storePath?: string;
  enabled: boolean;
  now?: number;
  /** Wake hook; the caller supplies the queue-owning path, this module never queues directly. */
  wake?: (input: { goal: SessionGoal; wait: SessionGoalWait }) => Promise<void> | void;
}): Promise<GoalWaitReconcileOutcome> {
  if (!params.enabled) {
    return "inert";
  }
  const now = params.now ?? Date.now();
  const snapshot = await getSessionGoal({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    now,
    persist: false,
  });
  const goal = snapshot.goal;
  if (!goal?.wait) {
    cancelGoalWaitTimer(params.sessionKey);
    return "none";
  }
  if (isGoalWaitPending(goal, now)) {
    if (params.wake) {
      // While the process runs, one timer targets the earliest due wait.
      armGoalWaitTimer({
        sessionKey: params.sessionKey,
        untilMs: goal.wait.untilMs,
        fire: () => {
          void reconcileGoalWait(params);
        },
      });
    }
    return "waiting";
  }
  const wait = goal.wait;
  const { cleared } = await clearSessionGoalWait({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    goalId: goal.id,
    expectedSetAtMs: wait.setAtMs,
    expectedUntilMs: wait.untilMs,
  });
  cancelGoalWaitTimer(params.sessionKey);
  if (!cleared) {
    // Another pass claimed this wait; never wake twice.
    return "none";
  }
  await params.wake?.({ goal, wait });
  return "woke";
}

/**
 * The durable wake: one model-only session event through the existing dispatch
 * (which owns the follow-up queue), the same path watcher reconciliation uses.
 * A wake that cannot be armed reports `false`; the caller turns that into a
 * loud failure instead of a silent no-op.
 */
export async function wakeGoalWaitThroughSessionEvent(params: {
  agentId: string;
  sessionKey: string;
  prompt: string;
}): Promise<boolean> {
  const { enqueueSessionEventForHost, captureSessionEventTargetForHost } =
    await import("./session-event-handoff.js");
  const target = await captureSessionEventTargetForHost(params.agentId, params.sessionKey, {});
  if (!target.sessionId) {
    log.warn("goal wait wake had no session to wake", {
      sessionKey: params.sessionKey,
    });
    return false;
  }
  enqueueSessionEventForHost(params.prompt, {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    source: "session_state",
    replyExpectation: "optional",
    expectedTarget: target,
  });
  return true;
}
