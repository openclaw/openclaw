import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type AdmittedSubagentOwner = {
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

export function isOwnedByAdmittedSession(entry: OwnedRun, owner: AdmittedSubagentOwner): boolean {
  const controller = resolveControllerSessionKey(entry);
  if (controller !== owner.key) {
    return false;
  }
  const agent = parseAgentSessionKey(controller)?.agentId ?? entry.requesterAgentId;
  const storePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  return (
    (!owner.agentId || (agent !== undefined && normalizeAgentId(agent) === owner.agentId)) &&
    (storePath === undefined || owner.storePaths.includes(storePath)) &&
    (entry.completionRequesterSessionId === undefined ||
      owner.sessionId === undefined ||
      entry.completionRequesterSessionId === owner.sessionId)
  );
}

export function collectSessionSubagentTree(owner: AdmittedSubagentOwner) {
  const runs = new Set<SubagentRunRecord>();
  const parentsByKey = new Map<string, SubagentRunRecord[]>();
  const ownsRoot = (entry: SubagentRunRecord) => isOwnedByAdmittedSession(entry, owner);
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
