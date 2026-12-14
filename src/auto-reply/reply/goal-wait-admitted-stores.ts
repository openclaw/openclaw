// The session stores this Gateway admitted, recorded so the goal-wait switch
// repair can touch exactly the stores a restart would have repaired.
//
// The list is a union over every producer: each Gateway startup phase that
// admits session databases records what it admitted, and arming a wait records
// the store that holds it. Registration is inert work - it records a path and an
// agent id, and starts no timer, no scan and no wake - so it is safe to record
// while the switch is off. Nothing here reads or writes a store; the repair and
// the startup pass do that.

export type GoalWaitAdmittedStore = { storePath: string; agentId: string };

const admitted = new Map<string, GoalWaitAdmittedStore>();

/**
 * Records admitted stores, deduplicated by store path. A phase that runs before
 * its databases exist must not erase what another phase already recorded, and a
 * store stays registered for the lifetime of the process: reconciling a store
 * that no longer holds a wait is a no-op.
 */
export function registerGoalWaitAdmittedStores(stores: readonly GoalWaitAdmittedStore[]): void {
  for (const store of stores) {
    admitted.set(store.storePath, { ...store });
  }
}

export function listGoalWaitAdmittedStores(): readonly GoalWaitAdmittedStore[] {
  return [...admitted.values()];
}

/** Test seam: drop the admitted-store list between fixtures. */
export function resetGoalWaitAdmittedStores(): void {
  admitted.clear();
}
