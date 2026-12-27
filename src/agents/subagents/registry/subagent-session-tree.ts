import { getSystemEventStorePath } from "../../../infra/system-event-ownership.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { matchesSubagentChildSessionIdentity } from "./subagent-child-owner-match.js";
import { captureSubagentRetainedWork } from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { listRunsForControllerFromRuns } from "./subagent-registry-queries.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

type AdmittedSubagentOwner = {
  key: string;
  agentId?: string;
  sessionId?: string;
  storePaths: readonly string[];
};

type OwnedRun = Pick<
  SubagentRunRecord,
  "controllerSessionKey" | "requesterSessionKey" | "requesterAgentId"
> &
  Partial<
    Pick<
      SubagentRunRecord,
      "controllerStorePath" | "requesterStorePath" | "completionRequesterSessionId"
    >
  >;

function controllerStore(entry: OwnedRun) {
  return entry.controllerSessionKey?.trim() ? entry.controllerStorePath : entry.requesterStorePath;
}

function isOwnedByAdmittedSession(entry: OwnedRun, owner: AdmittedSubagentOwner): boolean {
  const controller = resolveControllerSessionKey(entry);
  if (controller !== owner.key) {
    return false;
  }
  const agent = parseAgentSessionKey(controller)?.agentId ?? entry.requesterAgentId;
  const store = controllerStore(entry);
  return (
    (!owner.agentId || (agent !== undefined && normalizeAgentId(agent) === owner.agentId)) &&
    (store === undefined || owner.storePaths.includes(store)) &&
    (!entry.completionRequesterSessionId ||
      matchesSubagentChildSessionIdentity(
        { childSessionIdentity: owner.sessionId ? { sessionId: owner.sessionId } : undefined },
        { sessionId: entry.completionRequesterSessionId },
      ))
  );
}

export function collectSessionSubagentTree(owner: AdmittedSubagentOwner) {
  const ownsRoot = (entry: OwnedRun) => isOwnedByAdmittedSession(entry, owner);
  const spawnedBy = (entry: SubagentRunRecord, parent: SubagentRunRecord) => {
    const spawner = entry.requesterTurnRunId
      ? subagentRuns.get(entry.requesterTurnRunId)
      : undefined;
    const spawnedByParent = spawner !== undefined && isSameSubagentRunOwner(spawner, parent);
    const recordsBoth =
      Boolean(entry.completionRequesterSessionId) &&
      Boolean(parent.childSessionIdentity?.sessionId);
    const recordedForParent =
      recordsBoth &&
      matchesSubagentChildSessionIdentity(parent, {
        sessionId: entry.completionRequesterSessionId,
        lifecycleRevision: entry.completionRequesterLifecycleRevision,
      });
    if (spawner && !spawnedByParent) {
      return false;
    }
    if (recordsBoth ? !recordedForParent : !spawnedByParent) {
      return false;
    }
    const store = controllerStore(entry);
    if (store === undefined) {
      return true;
    }
    const key = parent.childSessionKey;
    const agent = parseAgentSessionKey(key)?.agentId ?? parent.childAgentId;
    return agent && agent !== owner.agentId
      ? store === getSystemEventStorePath(key, agent)
      : owner.storePaths.includes(store);
  };

  const roots = listRunsForControllerFromRuns(subagentRuns, owner.key).filter(
    (entry) => ownsRoot(entry) && !isDashboardSessionKey(entry.childSessionKey),
  );
  const runs = new Set(roots);
  for (const parent of runs) {
    for (const entry of listRunsForControllerFromRuns(subagentRuns, parent.childSessionKey)) {
      if (
        !runs.has(entry) &&
        !isDashboardSessionKey(entry.childSessionKey) &&
        spawnedBy(entry, parent)
      ) {
        runs.add(entry);
      }
    }
  }
  return { runs, ownsRoot, roots, live: [...runs].filter(captureSubagentRetainedWork()) };
}
