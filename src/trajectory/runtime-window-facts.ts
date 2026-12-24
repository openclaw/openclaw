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

let windows = new WeakMap<
  AgentDatabaseExecutionFileIdentity,
  Map<string, TrajectoryRuntimeWindowFacts>
>();

sessionChanges.subscribeFacts((change) => {
  if (!sessionChangeScopeAffectsStoredRows(change)) {
    return;
  }
  if ("sessionKey" in change && !change.factsInvalidated) {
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
  windows = new WeakMap();
});

export function takeTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
): TrajectoryRuntimeWindowFacts | undefined {
  const retained = windows.get(identity);
  const facts = retained?.get(sessionId);
  retained?.delete(sessionId);
  return facts;
}

export function publishTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
  facts: TrajectoryRuntimeWindowFacts,
): void {
  let retained = windows.get(identity);
  if (!retained) {
    retained = new Map();
    windows.set(identity, retained);
  }
  retained.set(sessionId, facts);
  if (retained.size > MAX_RETAINED_WINDOWS) {
    retained.delete(retained.keys().next().value!);
  }
}

export function clearTrajectoryRuntimeExpiry(
  identity: AgentDatabaseExecutionFileIdentity,
  sessionId: string,
) {
  delete windows.get(identity)?.get(sessionId)?.expired;
}

export function invalidateTrajectoryRuntimeWindowFacts(
  identity: AgentDatabaseExecutionFileIdentity,
): void {
  windows.delete(identity);
}
