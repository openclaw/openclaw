import { getSystemEventStorePath } from "../../../infra/system-event-ownership.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { matchesSubagentChildSessionIdentity } from "./subagent-child-owner-match.js";
import { captureSubagentRetainedWork } from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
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
  const runs = new Set<SubagentRunRecord>();
  const parentsByKey = new Map<string, SubagentRunRecord[]>();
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

  const belongs = (entry: SubagentRunRecord) =>
    ownsRoot(entry) ||
    (parentsByKey.get(resolveControllerSessionKey(entry)) ?? []).some((parent) =>
      spawnedBy(entry, parent),
    );
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of subagentRuns.values()) {
      if (!runs.has(entry) && belongs(entry) && !isDashboardSessionKey(entry.childSessionKey)) {
        runs.add(entry);
        parentsByKey.set(entry.childSessionKey, [
          ...(parentsByKey.get(entry.childSessionKey) ?? []),
          entry,
        ]);
        grew = true;
      }
    }
  }
  return {
    runs,
    ownsRoot,
    live: [...runs].filter(captureSubagentRetainedWork()),
    roots: [...runs].filter(ownsRoot),
  };
}
