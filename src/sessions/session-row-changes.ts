import type { DatabaseSync } from "node:sqlite";
import type {
  SessionMembershipFact,
  SessionMember,
  SessionParticipantRecord,
} from "../config/sessions/session-membership-facts.types.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import {
  hasSqlitePostCommitScope,
  publishSqliteCommittedState,
  stageSqliteCommittedPublication,
  stageSqliteTransactionState,
  type SqliteCommittedPublication,
} from "../infra/sqlite-post-commit.js";
import { resolveGlobalSet, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export type SessionRowFacts =
  | { kind: "unchanged" }
  | {
      kind: "replacement";
      membership: SessionMembershipFact;
      communicationBinding?: string;
      lifecycleChanged?: boolean;
    }
  | {
      kind: "acp";
      sessionId: string | undefined;
      lifecycleRevision: string | null;
      sessionStartedAt?: number;
      acp: SessionAcpMeta | null;
    }
  | {
      kind: "entry";
      previousSessionId: string | undefined;
      sessionId: string;
      category: string | null;
      clearMembers: boolean;
      communicationBinding?: string;
      lifecycleChanged?: boolean;
    }
  | {
      kind: "member";
      sessionId: string;
      identityId: string;
      present: boolean;
      access?: SessionMember["access"];
    }
  | {
      kind: "owner";
      sessionId: string;
      lifecycleRevision: string | null;
      owner: SessionEntry["owner"];
    }
  | {
      kind: "participants";
      projection?: Pick<SessionEntry, "participants" | "participantCount">;
      projectionChanged?: false;
      records?: readonly SessionParticipantRecord[];
      actorVersion?: { epoch: string; sequence: number };
    }
  | { kind: "category"; sessionId: string; category: string | null }
  | { kind: "removed"; transcriptInventoryUnchanged?: true };

export type SessionRowChange =
  | {
      sessionKey: string;
      agentId?: string;
      storePath?: string;
      scope?: "automation" | "runtime" | "session-entry" | "acp" | "transcript";
      runtimeSession?: { sessionId: string; agentId?: string };
      runtimeRunId?: string;
      factsInvalidated?: true | "category";
      facts?: SessionRowFacts;
    }
  | {
      all: true;
      scope: string | { agentId?: string; storePath?: string; topology?: true };
      runtimeSession?: { sessionId: string; agentId?: string };
      runtimeRunId?: string;
      factsInvalidated?: true;
    };

export function sessionChangeScopeAffectsStoredRows(change: SessionRowChange): boolean {
  if ("all" in change) {
    return (
      typeof change.scope !== "string" ||
      ![
        "profiles",
        "catalog",
        "acp",
        "agent-runs",
        "subagent-runs",
        "worker-placements",
        "worker-environments",
        "config",
        "config-presentation",
        "config-profiles",
        "runtime",
        "automation",
      ].includes(change.scope)
    );
  }
  return change.scope !== "automation" && change.scope !== "runtime" && change.scope !== "acp";
}

export function isSessionStoreTopologyChange(change: SessionRowChange): boolean {
  return (
    "all" in change &&
    (change.scope === "stores" ||
      (typeof change.scope === "object" && change.scope.topology === true))
  );
}

export async function readWithSessionStoreTopology<T>(
  read: () => Promise<T>,
  onDiscard?: () => void,
): Promise<T> {
  let changed: boolean;
  const stop = sessionChanges.subscribeFacts((change) => {
    if (isSessionStoreTopologyChange(change)) {
      changed = true;
      onDiscard?.();
    }
  });
  try {
    for (;;) {
      changed = false;
      try {
        const result = await read();
        if (!changed) {
          return result;
        }
      } catch (error) {
        if (!changed) {
          throw error;
        }
      }
    }
  } finally {
    stop();
  }
}

type SessionRowNotification =
  | Omit<
      Extract<SessionRowChange, { sessionKey: string }>,
      "facts" | "factsInvalidated" | "runtimeRunId"
    >
  | Omit<Extract<SessionRowChange, { all: true }>, "factsInvalidated" | "runtimeRunId">;

const listeners = resolveGlobalSet<(change: SessionRowNotification) => void>(
  Symbol.for("openclaw.sessionRowChanges"),
  "close-and-restart",
);
const factListeners = resolveGlobalSet<(change: SessionRowChange) => void>(
  Symbol.for("openclaw.sessionRowFactChanges"),
  "close-and-restart",
);
const projectionListeners = resolveGlobalSet<(change: SessionRowChange) => void>(
  Symbol.for("openclaw.sessionRowProjectionChanges"),
  "close-and-restart",
);
const invalidationSources = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionRowInvalidationSources"),
  () => new WeakMap<object, object>(),
);
const privateFacts = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionRowPrivateFacts"),
  () => new WeakMap<object, (() => void) | undefined>(),
);
const captures = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionRowChangeCaptures"),
  () => new WeakMap<DatabaseSync, Set<SessionRowChange[]>>(),
);

const rowRevision = resolveGlobalSingleton(Symbol.for("openclaw.sessionRowChangeRevision"), () => ({
  value: 0,
}));

export function readSessionRowChangeRevision(): number {
  return rowRevision.value;
}

export function captureSessionRowChanges<T>(
  database: EngineConnection,
  run: (changes: readonly SessionRowChange[]) => T,
) {
  const anchor = sqlPublicationAnchor(database);
  const changes: SessionRowChange[] = [];
  const active = captures.get(anchor) ?? new Set<SessionRowChange[]>();
  active.add(changes);
  captures.set(anchor, active);
  try {
    return { result: run(changes), changes };
  } finally {
    active.delete(changes);
    if (active.size === 0) {
      captures.delete(anchor);
    }
  }
}

export function sessionRowChangeSource(change: object): object {
  return invalidationSources.get(change) ?? change;
}

export const sessionChanges = {
  markFactsOnly<T extends SessionRowChange>(change: T, install?: () => void): T {
    privateFacts.set(change, install);
    return change;
  },
  subscribe(listener: (change: SessionRowNotification) => void): () => void {
    return registerListener(listeners, listener);
  },
  subscribeFacts(listener: (change: SessionRowChange) => void): () => void {
    return registerListener(factListeners, listener);
  },
  subscribeProjection(listener: (change: SessionRowChange) => void): () => void {
    return registerListener(projectionListeners, listener);
  },
  invalidate(change: SessionRowChange): void {
    rowRevision.value += 1;
    notifyListeners(factListeners, change);
    if (!privateFacts.has(change)) {
      notifyListeners(projectionListeners, change);
    }
  },
  emit(change: SessionRowChange, database?: EngineConnection): void {
    sessionChanges.emitBatch([change], database);
  },
  emitBatch(
    changes: readonly SessionRowChange[],
    database?: EngineConnection,
    beforePublicNotifications?: () => void,
  ): void {
    const anchor = database && sqlPublicationAnchor(database);
    if (anchor && hasSqlitePostCommitScope(anchor)) {
      for (const captured of captures.get(anchor) ?? []) {
        const start = captured.length;
        if (
          !stageSqliteTransactionState(anchor, {
            stage: () => captured.push(...changes),
            commit() {},
            rollback: () => captured.splice(start),
          })
        ) {
          throw new Error("Session receipt capture requires a transaction publication owner");
        }
      }
    }
    const visible = changes.filter((change) => !privateFacts.has(change));
    const install = (
      targets: Iterable<(change: SessionRowChange) => void>,
      batch: readonly SessionRowChange[],
    ) => {
      const failures: unknown[] = [];
      for (const change of batch) {
        notifyListeners(targets, change, (error) => failures.push(error));
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "Session committed fact installation failed");
      }
    };
    const publishFacts = () => {
      rowRevision.value += 1;
      for (const change of changes) {
        privateFacts.get(change)?.();
      }
      install(factListeners, changes);
    };
    const prepareObservers = () => {
      install(projectionListeners, visible);
    };
    const publish = () => {
      try {
        beforePublicNotifications?.();
      } finally {
        for (const change of visible) {
          let notification: SessionRowNotification;
          if ("sessionKey" in change) {
            notification = { sessionKey: change.sessionKey };
            if (Object.hasOwn(change, "agentId")) {
              notification.agentId = change.agentId;
            }
            if (Object.hasOwn(change, "storePath")) {
              notification.storePath = change.storePath;
            }
            if (Object.hasOwn(change, "scope")) {
              notification.scope = change.scope;
            }
          } else {
            notification = { all: true, scope: change.scope };
          }
          if (Object.hasOwn(change, "runtimeSession")) {
            notification.runtimeSession = change.runtimeSession;
          }
          notifyListeners(listeners, notification);
        }
      }
    };
    const publication: SqliteCommittedPublication = {
      installFacts: publishFacts,
      installProjection: prepareObservers,
      invalidate() {
        rowRevision.value += 1;
        const invalidations: SessionRowChange[] = changes.map((change) => {
          const invalidated: SessionRowChange =
            "sessionKey" in change
              ? { ...change, facts: undefined, factsInvalidated: true }
              : { ...change, factsInvalidated: true };
          invalidationSources.set(invalidated, sessionRowChangeSource(change));
          if (privateFacts.has(change)) {
            privateFacts.set(invalidated, undefined);
          }
          return invalidated;
        });
        const failures: unknown[] = [];
        for (const [targets, batch] of [
          [factListeners, invalidations],
          [projectionListeners, invalidations.filter((change) => !privateFacts.has(change))],
        ] as const) {
          try {
            install(targets, batch);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "Session publication invalidation failed");
        }
      },
      notify: publish,
    };
    if (!anchor || !stageSqliteCommittedPublication(anchor, publication)) {
      publishSqliteCommittedState(publication);
    }
  },
};
