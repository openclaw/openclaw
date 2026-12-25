import { LruCache } from "../infra/lru-cache.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import type { AgentDatabaseExecutionFileIdentity } from "../state/openclaw-agent-execution-contract.js";
import type { TrajectoryRuntimeWindowFacts } from "./runtime-store.contract.js";

const MAX_RETAINED_WINDOWS = 64;
const coldOwners = new LruCache<AgentDatabaseExecutionFileIdentity>(MAX_RETAINED_WINDOWS);

export function trajectoryWindowOwner(
  native: AgentDatabaseExecutionFileIdentity | undefined,
  observed: AgentDatabaseExecutionFileIdentity | undefined,
) {
  if (native) {
    coldOwners.delete(native.nativeLocation);
    return native;
  }
  if (!observed) {
    return undefined;
  }
  const previous = coldOwners.get(observed.nativeLocation);
  if (
    previous &&
    previous.physicalIdentity === observed.physicalIdentity &&
    previous.birthtime === observed.birthtime
  ) {
    return previous;
  }
  coldOwners.set(observed.nativeLocation, observed);
  return observed;
}

type SessionWindow = { sessionKey?: string; facts: TrajectoryRuntimeWindowFacts };
const windows = new LruCache<{
  identity: AgentDatabaseExecutionFileIdentity;
  sessions: Map<string, SessionWindow>;
}>(MAX_RETAINED_WINDOWS);

function retainedWindows(identity: AgentDatabaseExecutionFileIdentity) {
  const retained = windows.get(identity.nativeLocation);
  return retained?.identity === identity ? retained.sessions : undefined;
}

sessionChanges.subscribeFacts((change) => {
  if (!sessionChangeScopeAffectsStoredRows(change)) {
    return;
  }
  if (!("sessionKey" in change)) {
    windows.clear();
    return;
  }
  if (!change.factsInvalidated) {
    if (!change.facts || change.scope === "transcript") {
      return;
    }
    const facts = change.facts;
    if (
      facts.kind !== "removed" &&
      (facts.kind !== "entry" ||
        (facts.previousSessionId === facts.sessionId && !facts.lifecycleChanged)) &&
      (facts.kind !== "replacement" || facts.lifecycleChanged === false)
    ) {
      return;
    }
  }
  for (const location of windows.keys()) {
    const sessions = windows.peek(location)!.sessions;
    for (const [sessionId, { sessionKey }] of sessions) {
      if (sessionKey === undefined || sessionKey === change.sessionKey) {
        sessions.delete(sessionId);
      }
    }
    if (sessions.size === 0) {
      windows.delete(location);
    }
  }
});

export function takeTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
): TrajectoryRuntimeWindowFacts | undefined {
  const sessions = retainedWindows(identity);
  const facts = sessions?.get(sessionId)?.facts;
  sessions?.delete(sessionId);
  return facts;
}

export function publishTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
  facts: TrajectoryRuntimeWindowFacts,
  sessionKey?: string,
): void {
  let sessions = retainedWindows(identity);
  if (!sessions) {
    sessions = new Map();
    windows.set(identity.nativeLocation, { identity, sessions });
  }
  sessions.set(sessionId, { sessionKey, facts });
  if (sessions.size > MAX_RETAINED_WINDOWS) {
    sessions.delete(sessions.keys().next().value!);
  }
}

export function clearTrajectoryRuntimeExpiry(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
) {
  delete retainedWindows(identity)?.get(sessionId)?.facts.expired;
}

export function invalidateTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
): void {
  if (retainedWindows(identity)) {
    windows.delete(identity.nativeLocation);
  }
}
