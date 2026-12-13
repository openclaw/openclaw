import { resolveGlobalSet } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
export type SessionLifecycleEvent = {
  sessionKey: string;
  agentId?: string;
  parentSessionKey?: string;
  label?: string;
  displayName?: string;
  /** Runtime events preserve stored rows; entry events preserve worker placement facts. */
  scope?: "runtime" | "session-entry";
  /** The committed change affects model, account, or runtime catalog projection. */
  catalogChanged?: true;
} & (
  | { reason: string; swarmGroupId?: never; kind?: never; text?: never }
  | { reason: "swarm-note"; swarmGroupId: string; kind: "phase" | "log"; text: string }
);

export type SessionIdentityMutationTarget = {
  sessionId?: string;
  sessionKeys: readonly string[];
};

export type SessionIdentityMutation = {
  /** Physical source captured by the committing database owner. */
  databaseIdentity: string | symbol;
  /** Resolved operation scope for bare keys; qualified keys retain their own agent. */
  agentId: string;
} & (
  | {
      kind: "create" | "move" | "replace" | "reset";
      previous: SessionIdentityMutationTarget;
      current: SessionIdentityMutationTarget;
    }
  | {
      kind: "delete";
      previous: SessionIdentityMutationTarget;
    }
);

export type SessionIdentityMutationListener = (mutation: SessionIdentityMutation) => void;

type SessionLifecycleListener = (event: SessionLifecycleEvent) => void;

const SESSION_LIFECYCLE_LISTENERS = resolveGlobalSet<SessionLifecycleListener>(
  Symbol.for("openclaw.sessionLifecycleEventListeners"),
  "close-and-restart",
);
const SESSION_IDENTITY_MUTATION_LISTENERS = resolveGlobalSet<SessionIdentityMutationListener>(
  Symbol.for("openclaw.sessionIdentityMutationListeners"),
  "close-and-restart",
);
export function onSessionLifecycleEvent(listener: SessionLifecycleListener): () => void {
  return registerListener(SESSION_LIFECYCLE_LISTENERS, listener);
}

export function emitSessionLifecycleEvent(event: SessionLifecycleEvent): void {
  notifyListeners(SESSION_LIFECYCLE_LISTENERS, event);
}

export function onSessionIdentityMutation(listener: SessionIdentityMutationListener): () => void {
  return registerListener(SESSION_IDENTITY_MUTATION_LISTENERS, listener);
}

export function emitSessionIdentityMutation(mutation: SessionIdentityMutation): void {
  notifyListeners(SESSION_IDENTITY_MUTATION_LISTENERS, mutation);
}

/** A memory owner is already scoped by its sentinel root. Durable stores also carry their write target. */
type MaintenanceArchiveStore = { agentId: string; selector?: string; databasePath: string };
type MaintenanceArchiveListener = (event: {
  stateDir: string;
  store?: MaintenanceArchiveStore;
}) => Promise<boolean> | boolean;
const worktreeArchiveListeners = resolveGlobalSet<MaintenanceArchiveListener>(
  Symbol.for("openclaw.sessionMaintenanceWorktreeArchiveListeners"),
  "close-and-restart",
);
export function onMaintenanceWorktreeArchive(
  stateDir: string,
  listener: (store?: MaintenanceArchiveStore) => Promise<boolean> | boolean,
): () => void {
  const scoped: MaintenanceArchiveListener = (event) =>
    event.stateDir === stateDir && listener(event.store);
  worktreeArchiveListeners.add(scoped);
  return () => worktreeArchiveListeners.delete(scoped);
}
export async function emitMaintenanceWorktreeArchive(
  stateDir: string,
  store?: MaintenanceArchiveStore,
): Promise<void> {
  for (const listener of worktreeArchiveListeners) {
    if (await listener({ stateDir, store })) {
      return;
    }
  }
}
