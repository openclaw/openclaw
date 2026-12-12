import type { SessionsListResult } from "../../api/types.ts";
import { normalizeAgentId } from "./session-key.ts";
import {
  isPrimarySessionListQuery,
  isSameSessionListQuery,
  type ManagedSessionList,
} from "./session-list-query.ts";
import { publishManagedList } from "./session-managed-list-refresh.ts";
import { sessionListQueryKey } from "./session-requests.ts";
import type {
  SessionConnectionOwner,
  SessionListScope,
  SessionListSnapshot,
} from "./session-types.ts";

// Keep the admitted rows and pagination intact for rollback. Only a personal
// query excludes a projected Hide; Show cannot admit an unobserved row.
function presentedSnapshot(
  entry: ManagedSessionList,
  snapshot = entry.snapshot,
): SessionListSnapshot {
  const result = snapshot.result;
  if (!entry.query.involvingMe || !result?.sessions.some((row) => row.hiddenFromInvolvingMe)) {
    return snapshot;
  }
  const sessions = result.sessions.filter((row) => !row.hiddenFromInvolvingMe);
  return { ...snapshot, result: { ...result, sessions, count: sessions.length } };
}

/** Manage presentation leases on the roster owner's existing managed-list entries. */
export function createSessionPrimaryWindows(
  managedLists: Map<string, ManagedSessionList>,
  open: (scope: SessionListScope) => ManagedSessionList,
  onRetired: (agentIds: ReadonlySet<string>) => void,
  readPrimary: () => SessionListSnapshot,
) {
  let invalidationRevision = 0;
  const release = (entry: ManagedSessionList) => {
    if (entry.listeners.size === 0 && entry.retention === "depth") {
      entry.snapshot = {
        result: null,
        agentId: null,
        loading: false,
        error: null,
        readSucceeded: entry.snapshot.readSucceeded ?? false,
      };
      entry.receivedKeys.clear();
    }
    if (
      !entry.retention &&
      !entry.warmPrimary &&
      entry.listeners.size === 0 &&
      !entry.pending &&
      entry.reads.size === 0 &&
      managedLists.get(entry.key) === entry
    ) {
      entry.coordinator.dispose();
      managedLists.delete(entry.key);
    }
  };
  const retireWarmLists = (matches: (entry: ManagedSessionList) => boolean = () => true) => {
    const retiredAgents = new Set<string>();
    for (const entry of managedLists.values()) {
      if (!entry.warmPrimary || !matches(entry)) {
        continue;
      }
      entry.warmPrimary = false;
      entry.retention = null;
      if (entry.scope.agentId) {
        retiredAgents.add(normalizeAgentId(entry.scope.agentId));
      }
      release(entry);
    }
    // Consumers must withdraw a retired window even while its replacement RPC is pending.
    if (retiredAgents.size > 0) {
      onRetired(retiredAgents);
    }
  };

  /** Subscribe through the managed owner, retiring any independent primary presentation lease. */
  const subscribe = (
    entry: ManagedSessionList,
    listener: (snapshot: SessionListSnapshot) => void,
    pageActive: boolean,
  ) => {
    const subscribed = (snapshot: SessionListSnapshot) =>
      listener(presentedSnapshot(entry, snapshot));
    entry.listeners.add(subscribed);
    // Observed queries own independent membership rather than a primary warm lease.
    retireWarmLists((candidate) => candidate === entry);
    entry.coordinator.setActive(pageActive);
    return () => {
      entry.listeners.delete(subscribed);
      if (entry.listeners.size > 0 || managedLists.get(entry.key) !== entry) {
        return;
      }
      // Keep invalidation dormant until observed again, without runnable queued work.
      entry.coordinator.setActive(false, entry.queued !== null);
      entry.queued = null;
      entry.retention =
        entry.retention &&
        entry.scope.source === "sidebar" &&
        entry.query.excludeSubagentKeys === true &&
        isPrimarySessionListQuery({ ...entry.scope, excludeSubagentKeys: false })
          ? "depth"
          : null;
      if (entry.retention === "depth") {
        entry.readGeneration += 1;
        entry.readRevision = 0;
      }
      // Admitted requests release their entry through the same guarded owner on settlement.
      release(entry);
    };
  };

  return {
    subscribe,
    release,
    snapshot(this: void, scope: SessionListScope): SessionListSnapshot {
      if (isPrimarySessionListQuery(scope)) {
        const { result, agentId, loading, error, startupPending } = readPrimary();
        return { result, agentId, loading, error, startupPending };
      }
      const entry = managedLists.get(sessionListQueryKey(scope));
      return entry
        ? presentedSnapshot(entry)
        : { result: null, agentId: null, loading: false, error: null };
    },
    /** Own an observed query subscription and fence explicit refresh against disposal. */
    observe(
      entry: ManagedSessionList,
      listener: (snapshot: SessionListSnapshot) => void,
      pageActive: boolean,
      connectionOwner: SessionConnectionOwner,
      refresh: (coverPending: boolean) => Promise<unknown>,
    ) {
      const unsubscribe = subscribe(entry, listener, pageActive);
      let disposed = false;
      const check = () => {
        if (disposed || managedLists.get(entry.key) !== entry) {
          throw new Error("This session query has been disposed.");
        }
      };
      try {
        listener(presentedSnapshot(entry));
      } catch (error) {
        unsubscribe();
        throw error;
      }
      return {
        async refresh(options?: { minimumRows: number }) {
          check();
          const connection = connectionOwner.capture();
          if (!connection) {
            throw new Error("The session query is unavailable while disconnected. Try again.");
          }
          const coverPending =
            options !== undefined &&
            [...entry.reads].some(
              (read) =>
                read.managed &&
                ((read.params.offset ?? 0) > 0 || (read.params.limit ?? 0) < options.minimumRows),
            );
          if (options) {
            // A caller can verify or restore a prefix it explicitly paged without
            // changing this observation's identity or its incremental page size.
            entry.retainedLimit = Math.max(entry.retainedLimit, options.minimumRows);
          }
          await refresh(coverPending);
          check();
          if (!connectionOwner.isCurrent(connection)) {
            throw new Error("The session query connection changed. Try again.");
          }
          if (entry.snapshot.error) {
            throw new Error(entry.snapshot.error);
          }
        },
        dispose(this: void) {
          if (!disposed) {
            disposed = true;
            unsubscribe();
          }
        },
      };
    },
    retire: retireWarmLists,
    get revision() {
      return invalidationRevision;
    },
    /** Fence active reads and retire matching presentation leases. */
    invalidate(matches: (entry: ManagedSessionList) => boolean, activeQuery: SessionListScope) {
      const active = managedLists.get(sessionListQueryKey(activeQuery));
      if (!active || matches(active)) {
        invalidationRevision += 1;
      }
      retireWarmLists(matches);
    },
    /** Capture one accepted primary window without changing an observed query's membership. */
    capture(scope: SessionListScope, result: SessionsListResult, epoch: number) {
      const key = sessionListQueryKey(scope);
      retireWarmLists((entry) => entry.scope.agentId === scope.agentId && entry.key !== key);
      const entry = open(scope);
      if (entry.listeners.size > 0 || entry.pending) {
        retireWarmLists((candidate) => candidate === entry);
        return;
      }
      entry.warmPrimary = true;
      entry.connectionEpoch = epoch;
      publishManagedList(entry, {
        result,
        agentId: scope.agentId ? normalizeAgentId(scope.agentId) : null,
        loading: false,
        error: null,
      });
    },
    /** Return only a live, unobserved, exact-query presentation lease. */
    presentation(
      query: SessionListScope,
      epoch: number,
    ): Pick<SessionListSnapshot, "result" | "agentId"> | null {
      if (!isPrimarySessionListQuery(query)) {
        return null;
      }
      for (const entry of managedLists.values()) {
        if (
          entry.warmPrimary &&
          entry.listeners.size === 0 &&
          !entry.pending &&
          !entry.snapshot.loading &&
          entry.snapshot.error === null &&
          entry.connectionEpoch === epoch &&
          isSameSessionListQuery(entry.scope, query, true)
        ) {
          return { result: entry.snapshot.result, agentId: entry.snapshot.agentId };
        }
      }
      return null;
    },
  };
}
