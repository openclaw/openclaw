import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
// Startup reconciliation for persisted goal waits.
//
// The in-process timer that targets a due wait dies with the process, but the
// wait itself is session state in the store. Without this pass a restart would
// leave a persisted wait with no timer: the deadline would only be noticed by a
// later turn, and a goal with no further turn would stall silently - exactly the
// failure class the feature removes. This pass re-arms a timer for every still
// pending wait (derived from the stored wait, never from the earlier list snapshot)
// and hands every wait whose deadline already passed to the one accept-then-clear
// handoff; a refused wake stays stored for the next pass.
//
// It is idempotent by construction: `reconcileGoalWait` accepts the wake first
// and clears the due wait only afterwards, with a conditional clear bound to the
// observed incarnation and `setAtMs`/`untilMs`. Within one process run a second
// pass therefore either finds the wait still stored (the wake never landed - retry)
// or its identity already accepted, and never starts a second turn. A restart
// replay of an accepted-but-uncleared wait is *not* collapsed: it mints a fresh run
// id and the pending-input owner refuses it (see docs/specs/goal-wait.md,
// "Measured boundary on this base").
// With the global switch off the whole pass is skipped, so a stored wait stays
// inert and startup costs nothing for the default configuration.
import { listSessionEntriesCore } from "../../config/sessions/session-accessor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkAdmission } from "../../process/gateway-work-admission.js";
import { listGoalWaitAdmittedStores } from "./goal-wait-admitted-stores.js";
import type { GoalWaitWakeInput } from "./goal-wait.js";
import { reconcileGoalWait, wakeGoalWait } from "./goal-wait.js";

const log = createSubsystemLogger("auto-reply/goal-wait");

export type GoalWaitStartupOutcome = {
  /** Sessions of this store that carry an active goal with a stored wait. */
  scanned: number;
  /** Waits still in the future; their process timer was re-armed. */
  pending: number;
  /** Waits whose deadline had passed; one continuation each was enqueued. */
  woke: number;
};

/**
 * Reconciles every persisted goal wait of one session store.
 *
 * Called from the Gateway's session startup maintenance for each admitted store
 * with the global switch resolved once. Never throws: a store that cannot be
 * listed is logged and skipped, because a failed reconciliation must not fail
 * startup - the next admitted turn still reconciles that session.
 */
export async function reconcileGoalWaitsForStore(params: {
  storePath: string;
  agentId: string;
  enabled: boolean;
  now?: number;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: (input: GoalWaitWakeInput) => Promise<boolean | void> | boolean | void;
}): Promise<GoalWaitStartupOutcome> {
  const outcome: GoalWaitStartupOutcome = { scanned: 0, pending: 0, woke: 0 };
  if (!params.enabled) {
    return outcome;
  }
  let entries: ReturnType<typeof listSessionEntriesCore>;
  try {
    entries = listSessionEntriesCore({ storePath: params.storePath });
  } catch (error) {
    log.warn("goal wait startup reconciliation could not list the session store", {
      storePath: params.storePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return outcome;
  }
  for (const { sessionKey, entry } of entries) {
    const goal = entry.goal;
    if (goal?.status !== "active" || !goal.wait) {
      continue;
    }
    outcome.scanned += 1;
    const result = await reconcileGoalWait({
      sessionKey,
      storePath: params.storePath,
      agentId: params.agentId,
      enabled: true,
      ...(params.now !== undefined ? { now: params.now } : {}),
      wake: params.wake ?? ((input) => wakeGoalWait(input, params.agentId, sessionKey)),
    });
    if (result === "waiting") {
      outcome.pending += 1;
    } else if (result === "woke") {
      outcome.woke += 1;
    }
  }
  return outcome;
}

// The admitted-store registry lives in its own module so the arming path can
// record a store without importing this one (and without a cycle). Re-exported
// here because this module is where the startup and switch-repair callers look.
export {
  listGoalWaitAdmittedStores,
  registerGoalWaitAdmittedStores,
  resetGoalWaitAdmittedStores,
  type GoalWaitAdmittedStore,
} from "./goal-wait-admitted-stores.js";

export type GoalWaitSwitchEnableRepair = {
  stores: number;
  pending: number;
  woke: number;
};

/**
 * The off -> on repair. The switch is read from the applied runtime configuration
 * everywhere, so turning the feature off leaves a stored wait inert (no wake, no
 * polling) and turning it back on must not require a restart or fresh chat
 * traffic. This runs only the goal-wait portion of startup reconciliation -
 * re-arm a wait still in the future, deliver a due one through the one
 * accept-then-clear handoff - over the admitted stores, as Gateway-owned detached
 * work so the wake's capture fence is never bound to the reload transaction's
 * caller.
 *
 * Never throws: a store that cannot be reconciled is logged and left to the next
 * pass, exactly like the startup pass.
 */
export async function repairGoalWaitsForSwitchEnable(
  params: {
    now?: number;
    /** Test seam; defaults to the durable session-event wake. */
    wake?: (input: GoalWaitWakeInput) => Promise<boolean | void> | boolean | void;
  } = {},
): Promise<GoalWaitSwitchEnableRepair> {
  const repair: GoalWaitSwitchEnableRepair = { stores: 0, pending: 0, woke: 0 };
  const stores = listGoalWaitAdmittedStores();
  if (stores.length === 0) {
    return repair;
  }
  await runWithGatewayDetachedWorkAdmission(
    () =>
      withoutGatewayToolCallerIdentity(async () => {
        for (const store of stores) {
          try {
            const outcome = await reconcileGoalWaitsForStore({
              storePath: store.storePath,
              agentId: store.agentId,
              enabled: true,
              ...(params.now !== undefined ? { now: params.now } : {}),
              ...(params.wake ? { wake: params.wake } : {}),
            });
            repair.stores += 1;
            repair.pending += outcome.pending;
            repair.woke += outcome.woke;
          } catch (error) {
            log.warn("goal wait switch repair could not reconcile a store", {
              storePath: store.storePath,
              agentId: store.agentId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }),
    "goal-wait:switch-repair",
  );
  return repair;
}
