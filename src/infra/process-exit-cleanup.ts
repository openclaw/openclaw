import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type ExitRegistration = { close: () => void };
type ExitCleanupGroup = {
  pending: Set<ExitRegistration>;
  dispatch: () => void;
};
const cleanupState = resolveGlobalSingleton(
  Symbol.for("openclaw.processExitCleanup"),
  (): { lastGroup?: ExitCleanupGroup } => ({}),
);

function detachEmptyGroup(group: ExitCleanupGroup): void {
  if (group.pending.size > 0) {
    return;
  }
  if (cleanupState.lastGroup === group) {
    cleanupState.lastGroup = undefined;
  }
  process.removeListener("exit", group.dispatch);
}

export function registerProcessExitCleanup(closeAll: () => void): () => void {
  const registration = { close: closeAll };
  let group = cleanupState.lastGroup;
  if (!group || process.listeners("exit").at(-1) !== group.dispatch) {
    const pending = new Set([registration]);
    const created: ExitCleanupGroup = {
      pending,
      dispatch: () => {
        const snapshot = [...pending];
        pending.clear();
        detachEmptyGroup(created);
        for (const entry of snapshot) {
          try {
            entry.close();
          } catch {}
        }
      },
    };
    process.on("exit", created.dispatch);
    cleanupState.lastGroup = group = created;
  } else {
    group.pending.add(registration);
  }
  const owner = group;
  return () => {
    owner.pending.delete(registration);
    detachEmptyGroup(owner);
  };
}
