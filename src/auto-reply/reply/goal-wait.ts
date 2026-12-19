import { resolveScheduledToolPolicyContext } from "../../agents/scheduled-tool-policy.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { getRuntimeConfigSnapshot } from "../../config/config.js";
import { isGoalWaitEnabled } from "../../config/sessions/goal-wait-config.js";
import { clearSessionGoalWait, getSessionGoal } from "../../config/sessions/goals.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry, SessionGoal, SessionGoalWait } from "../../config/sessions/types.js";
import {
  restoreCronPinnedExecGrant,
  resolveCronToolsAllowExecTargetRecoveryError,
} from "../../cron/scheduled-tool-policy.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  issueEndedCronRunContinuation,
  type EndedCronRunContinuation,
} from "../../infra/agent-run-registry.automation.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkAdmission } from "../../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
// Explicit, durable goal waits (opt-in `goal_wait`): the wait-aware prompt, the
// one in-process timer per session, and the idempotent reconciliation pass.
//
// Ownership is deliberately narrow. The goal store owns the persistent wait
// state; this module owns `is it pending / is it due / how do we wake`; the
// follow-up queue keeps custody of every automatic turn (the wake goes through
// the session-event dispatch, which is the existing owner of starting a turn in
// a session). There is no second scheduler and no second queue.
//
// Two rules run through everything here. First, the **persisted wait is the truth**:
// the process timer is only its projection - an acceleration that spares the next turn
// from noticing the deadline first - so a fire that does not find its own instance in
// the store does nothing at all. Second, **exactly one wait exists per session goal**
// (`setSessionGoalWait` refuses a second one), so the slot can be strictly
// forward-only: a wait instance is never resurrected, every arm names the wait it
// belongs to, and an arm whose instance is older than the entry standing in the slot
// is refused instead of overwriting a newer wait's deadline. Together the two rules
// make the overlap class of the round-4 review impossible by construction: there is
// never a second concurrent wait to confuse, and a superseded pass can neither set
// nor tear down a newer wait's deadline. See docs/specs/goal-wait.md.
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { registerGoalWaitAdmittedStores } from "./goal-wait-admitted-stores.js";
import type { SessionEventTarget } from "./session-event-contract.js";

const log = createSubsystemLogger("auto-reply/goal-wait");

/** Message in the wake prompt that names the deliberate wait and its budget. */
export const GOAL_WAIT_WAKE_MARKER = "You waited on purpose via goal_wait";
/** Message used when the wait budget forced the loop to continue instead. */
export const GOAL_WAIT_BUDGET_MARKER = "make progress, do not wait";

/** Bounded retry for a due wait whose wake was not durably accepted. */
const GOAL_WAIT_WAKE_RETRY_MS = 5_000;

/**
 * The global switch as it stands *now*. A timer outlives the run that armed it,
 * so a wake that is armed outside that run resolves the switch at fire time
 * instead of freezing the value it was armed with: with the switch off a stored
 * wait is inert (no suppression, no wake), exactly as the ADR promises. An
 * unprepared runtime config counts as off - the feature is opt-in.
 */
export function resolveGoalWaitRuntimeSwitch(): boolean {
  const cfg = getRuntimeConfigSnapshot();
  return cfg ? isGoalWaitEnabled(cfg) : false;
}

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
// One timer per session key, and each entry records the wait *instance* it belongs
// to (`setAtMs`). Every slot mutation is bound to that instance: an arm may only move
// the slot forward (or refresh its own instance), and a cancel may only remove the
// entry of the instance its caller observed. A superseded pass can therefore neither
// displace nor tear down a newer wait's deadline.
type GoalWaitTimer = {
  sessionKey: string;
  untilMs: number;
  /** Identity of the stored wait this entry belongs to (`wait.setAtMs`). */
  setAtMs: number;
  handle: GoalWaitTimerHandle;
};

/** Identity of one stored wait, as the timer records it. */
export type GoalWaitTimerIdentity = { setAtMs: number };

/** One stored wait as a timer arm sees it: its deadline and its instance. */
export type GoalWaitStoredWait = { setAtMs: number; untilMs: number };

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
 * Arms (or re-arms) the single in-process timer for a session. The timer is only a
 * projection of the *stored* wait: an acceleration that saves the next turn from
 * noticing the deadline first, never a second source of truth. Every arm names the
 * wait instance it belongs to (`setAtMs`), and the slot is strictly forward-only:
 *
 * 1. Exactly one wait exists per goal, and a new wait is always a strictly later
 *    write, so the wait instances the process sees are totally ordered by `setAtMs`
 *    and an instance is never resurrected.
 * 2. An arm naming a newer instance replaces the slot unconditionally, whatever stood
 *    there before. That is what lets a later, shorter wait arm over an abandoned or
 *    superseded timer.
 * 3. An arm naming a *strictly older* instance is refused (`false`) and changes
 *    nothing. This is the whole point of "exactly one wait": a superseded pass - one
 *    whose store read was delayed until after `/goal resume` and a newer `goal_wait` -
 *    can no longer put its own outdated deadline back into the slot and strand the
 *    newer wait.
 * 4. Every fire re-reads the store and does nothing at all unless the store still
 *    holds exactly this instance (`fireGoalWaitForStoredInstance`), so a timer that
 *    outlives its wait can never wake, clear or move anything.
 *
 * Returns `true` when the timer was armed.
 */
export function armGoalWaitTimer(params: {
  sessionKey: string;
  untilMs: number;
  /** The wait instance this arm belongs to; recorded for a later arm/cancel to bind to. */
  setAtMs: number;
  fire: () => void;
}): boolean {
  const standing = timers.get(params.sessionKey);
  if (standing && standing.setAtMs > params.setAtMs) {
    // Rule 3: a strictly older instance never displaces a newer wait's entry.
    log.warn("goal wait arm was refused", {
      sessionKey: params.sessionKey,
      armSetAtMs: params.setAtMs,
      standingSetAtMs: standing.setAtMs,
    });
    return false;
  }
  // Rule 2: this arm names the newest wait its caller knows, so it replaces the
  // previous entry unconditionally - the timer only ever projects the stored wait.
  cancelGoalWaitTimer(params.sessionKey);
  const delay = Math.max(0, Math.min(params.untilMs - Date.now(), 2_147_483_647));
  // The timeout is created outside the tool-caller identity on purpose: a timer
  // outlives the run that armed it, and that run's caller identity (its receipt
  // authority and approval signals) is closed long before the deadline. An
  // inherited identity makes the wake fail its own capture fence - measured as
  // "Session event producer no longer owns its invocation" - with nothing left
  // to retry once the wait had been cleared. Detaching at creation is what lets
  // the deadline deliver its wake at all.
  const handle = withoutGatewayToolCallerIdentity(() =>
    setTimeout(() => {
      const current = timers.get(params.sessionKey);
      // A superseded arm must not cancel a newer timer: only the winning handle
      // mutates the map or fires, so a late callback cannot cancel a new arm.
      // The fire itself then re-reads the store and acts only on its own instance
      // (rule 4), so even a callback that got here changes nothing for a newer wait.
      if (current && current.handle !== handle) {
        return;
      }
      timers.delete(params.sessionKey);
      try {
        params.fire();
      } catch (error) {
        log.warn("goal wait timer fired into an error", {
          sessionKey: params.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, delay),
  );
  // A pending timer must never hold the process open on its own.
  handle.unref?.();
  timers.set(params.sessionKey, {
    sessionKey: params.sessionKey,
    untilMs: params.untilMs,
    setAtMs: params.setAtMs,
    handle,
  });
  return true;
}

/**
 * Runs one timer-driven reconciliation, but only while the store still holds exactly
 * the instance the timer was armed for (rule 4). A timer never establishes that a
 * deadline exists; it only spares the next turn from noticing it first. A fire whose
 * instance is gone (cleared, or replaced by a newer wait) therefore does nothing at
 * all - no wake, no clear, no slot change; its own callback already removed the entry
 * and a newer wait keeps its own timer.
 *
 * A store read that fails says nothing about the wait, so the fire is skipped and the
 * next reconciliation occasion (a turn, the off -> on edge, a restart) repairs it.
 *
 * Returns `true` when the callback ran because the store held the instance.
 */
export async function fireGoalWaitForStoredInstance(params: {
  sessionKey: string;
  storePath?: string;
  /** The wait instance this timer was armed for. */
  setAtMs: number;
  run: () => Promise<unknown>;
}): Promise<boolean> {
  let stored: GoalWaitStoredWait | null;
  try {
    stored = await readStoredGoalWait({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
    });
  } catch (error) {
    log.warn("goal wait fire could not read the store", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  if (!stored || stored.setAtMs !== params.setAtMs) {
    log.warn("goal wait fire skipped: the stored wait is not this timer's instance", {
      sessionKey: params.sessionKey,
      fireSetAtMs: params.setAtMs,
      storedSetAtMs: stored?.setAtMs ?? null,
    });
    return false;
  }
  await params.run();
  return true;
}

/**
 * Cancels the session's timer, but only when it belongs to the expected wait
 * instance. A pass that observed wait A and lost the conditional clear to a newer
 * wait B must not tear down B's timer: with an expected `setAtMs` given, an entry that
 * belongs to a different wait is left standing. Without an expectation the session
 * timer is cancelled unconditionally (the caller has to have confirmed that the entry
 * is its own, or that no wait is stored at all).
 */
export function cancelGoalWaitTimer(sessionKey: string, expected?: GoalWaitTimerIdentity): boolean {
  const existing = timers.get(sessionKey);
  if (!existing) {
    return false;
  }
  if (expected && existing.setAtMs !== expected.setAtMs) {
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
 * Reads the wait the *store* holds for a session, read-only: no write, no budget
 * adoption, no status change. This is the value every arm must be derived from
 * (rule 1) - `null` means the store holds no wait at all (no wait stored, or a
 * status transition such as `/goal resume` dropped it).
 */
export async function readStoredGoalWait(params: {
  sessionKey: string;
  storePath?: string;
  now?: number;
}): Promise<GoalWaitStoredWait | null> {
  const snapshot = await getSessionGoal({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
    persist: false,
  });
  const wait = snapshot.goal?.wait;
  return wait ? { setAtMs: wait.setAtMs, untilMs: wait.untilMs } : null;
}

/**
 * Projects the process timer onto the stored wait: reads the store and arms exactly
 * the wait it finds. This is what re-establishes a timer the process lost (a restart,
 * a reclaimed slot) without inventing a deadline from stale data: the slot is
 * forward-only, so this read can only ever advance it, never put an outdated deadline
 * back, and a store that holds no wait is simply left alone (the standing entry is
 * inert, because the fire re-reads the store).
 *
 * Returns `armed` when a timer for the stored wait is now in place, `cleared` when the
 * store held no wait, and `unknown` when the store could not be read - the standing
 * entry is then left alone rather than released on a guess.
 */
export async function projectGoalWaitTimer(params: {
  sessionKey: string;
  storePath?: string;
  now?: number;
  /** Owning agent for a fire; derived from the session key when omitted. */
  agentId?: string;
  /** Test seam; defaults to the live runtime switch, resolved at fire time. */
  isEnabled?: () => boolean;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
}): Promise<"armed" | "cleared" | "unknown"> {
  let stored: GoalWaitStoredWait | null;
  try {
    stored = await readStoredGoalWait({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
      ...(params.now !== undefined ? { now: params.now } : {}),
    });
  } catch (error) {
    log.warn("goal wait timer projection could not read the store", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return "unknown";
  }
  if (!stored) {
    return "cleared";
  }
  return armGoalWaitTimer({
    sessionKey: params.sessionKey,
    untilMs: stored.untilMs,
    setAtMs: stored.setAtMs,
    fire: goalWaitFire({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      setAtMs: stored.setAtMs,
      ...(params.isEnabled ? { isEnabled: params.isEnabled } : {}),
      ...(params.wake ? { wake: params.wake } : {}),
    }),
  })
    ? "armed"
    : "unknown";
}

/**
 * Identity of one stored wait, stable across every discovery pass.
 *
 * The timer, the turn gate and the startup scan can all observe the same wait;
 * they must not create three turns for it. The identity is derived from the exact
 * incarnation and wait observed in the store, so a later wait (a new deadline, a
 * re-arm, a replacement transcript) is a genuinely different identity while a
 * re-discovery of the same one reuses the same input identity, so two producers
 * do not start a second turn within one process run. That collapse is not carried
 * across a restart: a replay mints a fresh run id and the pending-input owner
 * refuses it (see `deliverGoalWaitWake`).
 */
export function buildGoalWaitWakeIdentity(params: {
  agentId: string;
  sessionKey: string;
  goalId: string;
  wait: Pick<SessionGoalWait, "setAtMs" | "untilMs">;
  sessionId?: string;
}): string {
  return [
    "goal-wait",
    "v1",
    params.agentId,
    params.sessionKey,
    params.sessionId ?? "",
    params.goalId,
    String(params.wait.setAtMs),
    String(params.wait.untilMs),
  ].join(":");
}

/** The wait a wake belongs to, plus the identity every producer must reuse. */
export type GoalWaitWakeInput = {
  goal: SessionGoal;
  wait: SessionGoalWait;
  sourceTurnId: string;
};

/** A wake seam reports false only when the wake was not durably accepted. */
type GoalWaitWake = (input: GoalWaitWakeInput) => Promise<boolean | void> | boolean | void;

/**
 * Runs one timer-driven reconciliation as Gateway-owned detached work.
 *
 * The deadline has no request of its own, so the callback must neither inherit
 * the arming invocation's caller identity nor be torn down with that request
 * scope. withoutGatewayToolCallerIdentity gives it a clean caller, and the
 * detached admission keeps the reconciliation inside the Gateway's
 * shutdown/restart accounting. A rejection is logged and left to the next
 * reconciliation pass instead of becoming an unhandled rejection.
 */
function runGoalWaitDetached(run: () => Promise<unknown>, sessionKey: string): void {
  void runWithGatewayDetachedWorkAdmission(
    () => withoutGatewayToolCallerIdentity(run),
    "goal-wait",
  ).catch((error: unknown) => {
    log.warn("goal wait timer reconciliation failed", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * The one timer callback, built by every arm site (the tool's write path, the
 * reconciliation's own projection and the bounded retry). It runs the reconciliation
 * as detached Gateway work, and only while the store still holds the wait this timer
 * was armed for (`fireGoalWaitForStoredInstance`, rule 4): a timer is an accelerator,
 * never a source of a deadline. The switch is resolved when the callback runs, never
 * when it was armed, so an operator who turns the feature off leaves a stored wait
 * inert instead of waking a goal.
 */
function goalWaitFire(params: {
  sessionKey: string;
  storePath?: string;
  /** Owning agent; the reconciliation derives it from the session key when omitted. */
  agentId?: string;
  /** The wait instance this timer was armed for. */
  setAtMs: number;
  /** Test seam; defaults to the live runtime switch, resolved at fire time. */
  isEnabled?: () => boolean;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
}): () => void {
  const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
  return () => {
    runGoalWaitDetached(
      () =>
        fireGoalWaitForStoredInstance({
          sessionKey: params.sessionKey,
          ...(params.storePath ? { storePath: params.storePath } : {}),
          setAtMs: params.setAtMs,
          run: () =>
            reconcileGoalWait({
              sessionKey: params.sessionKey,
              ...(params.storePath ? { storePath: params.storePath } : {}),
              ...(params.agentId ? { agentId: params.agentId } : {}),
              enabled: isEnabled(),
              ...(params.isEnabled ? { isEnabled: params.isEnabled } : {}),
              ...(params.wake ? { wake: params.wake } : {}),
            }),
        }),
      params.sessionKey,
    );
  };
}

/**
 * Arms the process-local timer for a freshly stored wait. Its only job is to run the
 * reconciliation pass at the deadline; the persisted wait remains the anchor, so a
 * lost timer (restart, sleep) is repaired by the next reconciliation.
 *
 * `setAtMs` is the instance of the wait that was just written: the write path passes
 * `setSessionGoalWait`'s own result, with no await in between, so the arm names the
 * newest wait by construction and always takes the slot (rules 2 and 3). A caller that
 * cannot name the stored wait arms nothing and the store stays the only anchor.
 *
 * The switch is resolved at fire time, never at arm time: an operator who turns the
 * feature off leaves every armed timer inert instead of waking a goal.
 */
export function armGoalWaitForSession(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  untilMs: number;
  /** Identity of the stored wait this arm belongs to (`wait.setAtMs`). */
  setAtMs?: number;
  /** Test seam; defaults to the live runtime switch. */
  isEnabled?: () => boolean;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
}): void {
  const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
  if (params.storePath) {
    // Record the store that now holds a wait. The off -> on switch repair later
    // reconciles exactly the stores the Gateway admitted; recording one is inert
    // and keeps that set correct even when the store was admitted after startup.
    registerGoalWaitAdmittedStores([{ storePath: params.storePath, agentId: params.agentId }]);
  }
  if (params.setAtMs === undefined) {
    return;
  }
  armGoalWaitTimer({
    sessionKey: params.sessionKey,
    untilMs: params.untilMs,
    setAtMs: params.setAtMs,
    // The store holds exactly this instance (the caller just wrote it), so the arm
    // names the newest wait and takes the slot, replacing whatever an earlier
    // `/goal resume` or a clear left behind.
    fire: goalWaitFire({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
      agentId: params.agentId,
      setAtMs: params.setAtMs,
      isEnabled,
      ...(params.wake ? { wake: params.wake } : {}),
    }),
  });
}

/** The wake hook shared by the timer and the reconciliation pass. */
export async function wakeGoalWait(
  input: GoalWaitWakeInput,
  agentId: string,
  sessionKey: string,
): Promise<boolean> {
  const prompt = buildGoalWaitWakePrompt({
    goal: input.goal,
    wait: input.wait,
    budgetExhausted: isWaitBudgetExhausted(input.goal),
  });
  const accepted = await wakeGoalWaitThroughSessionEvent({
    agentId,
    sessionKey,
    prompt,
    sourceTurnId: input.sourceTurnId,
    goal: input.goal,
    wait: input.wait,
  });
  if (!accepted) {
    // A wait that could not be accepted must fail loudly upstream; the caller
    // keeps the stored wait so the next reconciliation can retry it.
    log.warn("goal wait wake was not accepted", { sessionKey });
  }
  return accepted;
}

export type GoalWaitReconcileOutcome =
  | "inert"
  | "none"
  | "waiting"
  | "woke"
  // The wake was attempted but not durably accepted; the wait stays stored.
  | "unaccepted"
  // The store no longer holds the wait this pass observed (another pass cleared or
  // replaced it first); that pass owns the delivery and nothing was woken here.
  | "stale"
  // The goal is not active: a wait never revives a stopped goal, so nothing is
  // delivered and no timer is armed (the stored wait is left for an explicit resume).
  | "inactive";

/** Outcome of one accept-then-clear handoff. */
export type GoalWaitDeliveryOutcome =
  // The durable input owner accepted this wake; the matching wait was cleared.
  | "accepted"
  // The wake was attempted but not durably accepted; the wait stays stored.
  | "unaccepted"
  // The store no longer holds the observed wait (cleared, or replaced by a newer one):
  // nothing was woken, and the state that replaced it owns its own delivery.
  | "stale";

/**
 * The one durable handoff shared by every producer of a due wait: the arming
 * timer, the end-of-turn gate and the startup scan all stage the same wake and
 * clear the same wait here.
 *
 * It reads the store once before it stages anything and declines (`stale`) unless the
 * store still holds the observed instance, so a producer that only ever saw a
 * superseded wait wakes nothing.
 *
 * The wake is enqueued first and the stored wait is dropped only once the
 * durable input owner reports the input accepted, with a conditional clear bound
 * to the exact observed wait and session incarnation. A wake that was not
 * accepted leaves the wait stored and re-arms a bounded retry, so no producer
 * ever clears a wait it did not hand off. Every producer of the same wait derives
 * the same identity, so two passes that both reach this point collapse onto one
 * durable input instead of starting two turns.
 */
export async function deliverGoalWaitWake(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  sessionId?: string;
  goal: SessionGoal;
  wait: SessionGoalWait;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
  /** Test seam; defaults to the live runtime switch when this pass re-arms. */
  isEnabled?: () => boolean;
}): Promise<GoalWaitDeliveryOutcome> {
  // No wake for an instance the store no longer holds. This handoff runs for the
  // timer, the end-of-turn gate and the startup scan alike, so the rule "a superseded
  // wait produces no wake" is enforced where a wake starts, not only in the timer. A
  // store that cannot be read is not evidence of a cleared wait, so the handoff then
  // proceeds and the conditional clear below still decides.
  let currentWait: GoalWaitStoredWait | null | undefined;
  try {
    currentWait = await readStoredGoalWait({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
    });
  } catch (error) {
    log.warn("goal wait handoff could not read the store", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    currentWait = undefined;
  }
  if (currentWait !== undefined && currentWait?.setAtMs !== params.wait.setAtMs) {
    log.warn("goal wait handoff skipped: the stored wait is not the observed instance", {
      sessionKey: params.sessionKey,
      observedSetAtMs: params.wait.setAtMs,
      storedSetAtMs: currentWait?.setAtMs ?? null,
    });
    return "stale";
  }
  const sourceTurnId = buildGoalWaitWakeIdentity({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    goalId: params.goal.id,
    wait: params.wait,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
  const wake =
    params.wake ??
    ((input: GoalWaitWakeInput) => wakeGoalWait(input, params.agentId, params.sessionKey));
  let accepted: boolean;
  try {
    accepted = (await wake({ goal: params.goal, wait: params.wait, sourceTurnId })) !== false;
  } catch (error) {
    log.warn("goal wait wake was rejected before acceptance", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    accepted = false;
  }
  if (!accepted) {
    // Keep the wait and re-arm a bounded retry so this process does not wait for
    // fresh traffic to try again; the persisted wait remains the durable anchor.
    // The retry is the one entry whose deadline is deliberately *not* the stored
    // deadline (it re-runs the handoff soon instead of waiting for a deadline that
    // has already passed), so it re-reads the store after the await above and arms
    // only while the store still holds the instance this pass observed: a newer wait
    // owns its own deadline (rule 4), and a cleared one needs no retry at all.
    const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
    const retryWait = await readStoredGoalWait({
      sessionKey: params.sessionKey,
      ...(params.storePath ? { storePath: params.storePath } : {}),
    }).catch((error: unknown) => {
      log.warn("goal wait retry could not read the store", {
        sessionKey: params.sessionKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (retryWait?.setAtMs !== params.wait.setAtMs) {
      return "unaccepted";
    }
    // The retry is not a deadline: it re-runs the handoff soon instead of waiting for
    // a deadline that already passed, and its fire still validates the instance against
    // the store (rule 4), so a newer wait keeps its own timer and a cleared one retries
    // nothing. It is armed only after a successful read of the *same* instance above.
    armGoalWaitTimer({
      sessionKey: params.sessionKey,
      untilMs: Date.now() + GOAL_WAIT_WAKE_RETRY_MS,
      setAtMs: retryWait.setAtMs,
      fire: goalWaitFire({
        sessionKey: params.sessionKey,
        ...(params.storePath ? { storePath: params.storePath } : {}),
        agentId: params.agentId,
        setAtMs: retryWait.setAtMs,
        isEnabled,
        wake,
      }),
    });
    return "unaccepted";
  }
  const { cleared } = await clearSessionGoalWait({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    goalId: params.goal.id,
    expectedSetAtMs: params.wait.setAtMs,
    expectedUntilMs: params.wait.untilMs,
    ...(params.sessionId ? { expectedSessionId: params.sessionId } : {}),
  });
  // Cancel only this wait's timer. A pass that lost the conditional clear to a
  // newer wait must not tear down that newer wait's timer: the cancel is bound to
  // the observed instance, so the replacement keeps its armed deadline.
  cancelGoalWaitTimer(params.sessionKey, { setAtMs: params.wait.setAtMs });
  // A pass that lost the conditional clear left the winner owning delivery.
  return cleared ? "accepted" : "stale";
}

/**
 * Reconciles one session's persisted wait. Idempotent by construction: the wake
 * is accepted first and the stored wait is cleared only afterwards, with a
 * conditional clear bound to the exact observed wait and session incarnation.
 * A restart that re-reads the store therefore either finds the wait still stored
 * (the wake never landed - retry) or finds the accepted input's own recovery path
 * (the wake landed - never a second turn for the same identity).
 *
 * `enabled` is the global switch: with it off a stored wait is inert (no
 * suppression and no wake), exactly like a goal that predates the feature.
 */
export async function reconcileGoalWait(params: {
  sessionKey: string;
  storePath?: string;
  /** Owning agent; derived from the session key when a caller omits it. */
  agentId?: string;
  enabled: boolean;
  /** Test seam; defaults to the live runtime switch when this pass re-arms. */
  isEnabled?: () => boolean;
  now?: number;
  /** Wake hook; the caller supplies the queue-owning path, this module never queues directly. */
  wake?: GoalWaitWake;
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
    // Nothing is stored, so there is nothing to project and nothing to disarm: a
    // standing entry belongs to a wait the store no longer holds, and it is inert
    // (its fire re-reads the store) as well as harmless for a later wait (the slot is
    // forward-only). Cancelling it here would let a pass whose read was delayed tear
    // down a newer wait's timer - the item the round-4 review measured.
    return "none";
  }
  if (goal.status !== "active") {
    // A wait never revives a non-active goal (budget_limited, paused, usage_limited,
    // complete, blocked). Such a goal must never be woken: disarm the timer - bound to
    // the instance this pass observed, so a stale inactivity cannot disarm a newer
    // wait - and leave the stored wait untouched (an explicit /goal resume clears it,
    // exactly as the ADR says). Without this guard a stored wait on an inactive goal
    // fell straight through to delivery and woke an inactive goal.
    cancelGoalWaitTimer(params.sessionKey, { setAtMs: goal.wait.setAtMs });
    return "inactive";
  }
  if (isGoalWaitPending(goal, now)) {
    if (params.wake) {
      // While the process runs, one timer targets the stored wait. The projection
      // re-reads the store after this pass's own (possibly long delayed) read and arms
      // what it finds; because the slot is forward-only (rule 3), even a projection fed
      // by a delayed read can only ever arm a wait the process has already seen - it can
      // never put a superseded deadline back, and it never displaces a newer entry. The
      // re-armed pass re-resolves the switch when it fires, so the off state also
      // disarms a timer that an earlier, enabled pass put in place.
      const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
      const projection = await projectGoalWaitTimer({
        sessionKey: params.sessionKey,
        ...(params.storePath ? { storePath: params.storePath } : {}),
        now,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        isEnabled,
        ...(params.wake ? { wake: params.wake } : {}),
      });
      // The store no longer holds a wait this pass could project: another pass
      // cleared or replaced it while this read was in flight and owns the delivery.
      if (projection === "cleared") {
        return "stale";
      }
    }
    return "waiting";
  }
  const goalWait = goal.wait;
  const agentId = params.agentId ?? parseAgentSessionKey(params.sessionKey)?.agentId ?? "main";
  // Accept, then clear, through the one handoff every producer uses. The wake is
  // enqueued first and the stored wait is dropped only once the durable owner has
  // accepted it; a rejected wake keeps the wait stored and re-arms a bounded retry.
  const delivery = await deliverGoalWaitWake({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    agentId,
    ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
    goal,
    wait: goalWait,
    ...(params.wake ? { wake: params.wake } : {}),
    ...(params.isEnabled ? { isEnabled: params.isEnabled } : {}),
  });
  return delivery === "accepted" ? "woke" : delivery;
}

function resolveGoalWaitCronContinuationPolicy(entry: SessionEntry) {
  const continuation = entry.cronRunContinuation;
  if (!continuation) {
    throw new Error("Goal wait continuation requires a stored cron continuation marker");
  }
  const recoveryError = resolveCronToolsAllowExecTargetRecoveryError({
    requirement: continuation.toolsAllowExecTargetRequirement,
    execTarget: continuation.toolsAllowExecTarget,
  });
  if (recoveryError) {
    throw new Error("Goal wait continuation exec restriction is invalid");
  }
  const scheduledToolPolicy = resolveScheduledToolPolicyContext({
    toolsAllow: continuation.toolsAllow,
    scheduledToolPolicy: continuation.scheduledToolPolicy,
    callerOrigin: continuation.scheduledToolCallerOrigin,
    execTarget: continuation.toolsAllowExecTarget,
  });
  if (continuation.scheduledToolPolicy !== undefined && !scheduledToolPolicy) {
    throw new Error("Goal wait continuation scheduled tool policy cannot be normalized");
  }
  const toolsAllow = scheduledToolPolicy?.execTarget
    ? restoreCronPinnedExecGrant({
        toolsAllow: continuation.toolsAllow,
        requirement: continuation.toolsAllowExecTargetRequirement,
        execTarget: continuation.toolsAllowExecTarget,
      })
    : continuation.toolsAllow
      ? [...continuation.toolsAllow]
      : undefined;
  return { toolsAllow, scheduledToolPolicy };
}

function issueGoalWaitCronContinuation(params: {
  agentId: string;
  sessionKey: string;
  target: SessionEventTarget;
  goal: SessionGoal;
  wait: SessionGoalWait;
  env?: NodeJS.ProcessEnv;
}): EndedCronRunContinuation {
  const { agentId, sessionKey, target, goal, wait, env } = params;
  const { storePath, sessionId } = target;
  if (!storePath || !sessionId) {
    throw new Error("Goal wait continuation requires an existing target session");
  }
  const readEntry = () =>
    loadSessionEntry({
      agentId,
      sessionKey,
      storePath,
      ...(env ? { env } : {}),
    });
  const generation = getAgentEventLifecycleGeneration();
  let accepted = false;
  const assertCurrent = () => {
    if (getAgentEventLifecycleGeneration() !== generation) {
      throw new Error("Goal wait continuation lost its lifecycle generation");
    }
    const entry = readEntry();
    if (entry?.sessionId !== sessionId) {
      throw new Error("Goal wait continuation target session changed");
    }
    if (!entry.cronRunContinuation) {
      throw new Error("Goal wait continuation requires a stored cron continuation marker");
    }
    const storedGoal = entry.goal;
    if (storedGoal?.id !== goal.id || storedGoal.status !== "active") {
      throw new Error("Goal wait continuation no longer matches the stored goal");
    }
    if (
      !accepted &&
      (storedGoal.wait?.setAtMs !== wait.setAtMs || storedGoal.wait?.untilMs !== wait.untilMs)
    ) {
      throw new Error("Goal wait continuation no longer matches the stored wait");
    }
  };
  assertCurrent();
  const initial = readEntry();
  if (!initial || initial.sessionId !== sessionId) {
    throw new Error("Goal wait continuation target session changed");
  }
  const policy = resolveGoalWaitCronContinuationPolicy(initial);
  return issueEndedCronRunContinuation({
    sessionKey,
    assertCurrent,
    policy,
    onAccepted: () => {
      accepted = true;
    },
  });
}

/**
 * The durable wake: one model-only session event through the existing dispatch
 * (which owns the follow-up queue), the same path watcher reconciliation uses.
 * Reports the durable acceptance: true only once the input owner adopted the
 * occurrence or committed it to the follow-up queue. The stable sourceTurnId is
 * the wait identity, so a second discovery of the same wait replays onto this
 * one durable input instead of starting another turn.
 */
export async function wakeGoalWaitThroughSessionEvent(params: {
  agentId: string;
  sessionKey: string;
  prompt: string;
  /** Stable wait identity; identical re-discovery must reuse this exact key. */
  sourceTurnId: string;
  /** The stored due wait this wake continues; only the host permit uses it. */
  goal?: SessionGoal;
  wait?: SessionGoalWait;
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
  const sessionKey = target.sessionKey ?? params.sessionKey;
  let continuation: EndedCronRunContinuation | undefined;
  if (params.goal && params.wait && isCronRunSessionKey(sessionKey)) {
    const { readSessionEventTargetEnvironment } = await import("./session-event-target.js");
    continuation = issueGoalWaitCronContinuation({
      agentId: target.agentId ?? params.agentId,
      sessionKey,
      target,
      goal: params.goal,
      wait: params.wait,
      env: readSessionEventTargetEnvironment(target),
    });
  }
  const receipt = enqueueSessionEventForHost(params.prompt, {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    source: "session_state",
    replyExpectation: "optional",
    expectedTarget: target,
    sourceTurnId: params.sourceTurnId,
    ...(continuation ? { endedCronRunContinuation: continuation } : {}),
  });
  // The wait may only be cleared once the wake is durably accepted; a rejection
  // or a settled failure must keep the stored wait for the next reconciliation.
  const acceptance = await receipt.accepted;
  if (!acceptance.ok) {
    log.warn("goal wait wake was not accepted", {
      sessionKey: params.sessionKey,
      error: acceptance.error,
    });
  }
  return acceptance.ok;
}
