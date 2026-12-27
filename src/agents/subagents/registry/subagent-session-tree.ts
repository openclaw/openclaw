import { isSystemEventStoreCurrent } from "../../../infra/system-event-ownership.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentOwnerSession = { key: string; agentId?: string };

type OwnedRun = Pick<
  SubagentRunRecord,
  "controllerSessionKey" | "requesterSessionKey" | "requesterAgentId"
> &
  Partial<Pick<SubagentRunRecord, "controllerStorePath" | "requesterStorePath">>;

export function isOwnedBySession(entry: OwnedRun, session: SubagentOwnerSession): boolean {
  const controller = resolveControllerSessionKey(entry);
  if (controller !== session.key) {
    return false;
  }
  const owner = parseAgentSessionKey(controller)?.agentId ?? entry.requesterAgentId;
  const ownerAgentId = owner ? normalizeAgentId(owner) : undefined;
  if (session.agentId && ownerAgentId !== session.agentId) {
    return false;
  }
  const storePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  return storePath === undefined || isSystemEventStoreCurrent(controller, storePath, ownerAgentId);
}

export type AdmittedSubagentOwner = {
  key: string;
  agentId?: string;
  sessionId?: string;
  storePaths: readonly string[];
};

function inAdmittedStore(entry: OwnedRun, storePaths: readonly string[]): boolean {
  const storePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  return storePath === undefined || storePaths.includes(storePath);
}

export function collectSessionSubagentTree(owner: AdmittedSubagentOwner) {
  const runs = new Set<SubagentRunRecord>();
  const parentsByKey = new Map<string, SubagentRunRecord[]>();
  const ownsRoot = (entry: SubagentRunRecord) => {
    if (resolveControllerSessionKey(entry) !== owner.key) {
      return false;
    }
    const agent = parseAgentSessionKey(owner.key)?.agentId ?? entry.requesterAgentId;
    return (
      (!owner.agentId || (agent !== undefined && normalizeAgentId(agent) === owner.agentId)) &&
      inAdmittedStore(entry, owner.storePaths) &&
      (entry.completionRequesterSessionId === undefined ||
        owner.sessionId === undefined ||
        entry.completionRequesterSessionId === owner.sessionId)
    );
  };
  const spawnedBy = (entry: SubagentRunRecord, parent: SubagentRunRecord) =>
    (!entry.requesterTurnRunId ||
      !subagentRuns.has(entry.requesterTurnRunId) ||
      entry.requesterTurnRunId === parent.runId) &&
    (entry.completionRequesterSessionId === undefined ||
      parent.childSessionIdentity?.sessionId === undefined ||
      entry.completionRequesterSessionId === parent.childSessionIdentity.sessionId);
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
    live: [...runs].filter((entry) => entry.execution.status !== "terminal"),
    roots: [...runs].filter(ownsRoot),
  };
}
