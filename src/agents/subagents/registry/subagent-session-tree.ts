import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { matchesSubagentChildSessionIdentity } from "./subagent-child-owner-match.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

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

function inAdmittedStore(entry: OwnedRun, storePaths: readonly string[]): boolean {
  const storePath = entry.controllerSessionKey?.trim()
    ? entry.controllerStorePath
    : entry.requesterStorePath;
  return storePath === undefined || storePaths.includes(storePath);
}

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
  const ownsRoot = (entry: SubagentRunRecord) => isOwnedByAdmittedSession(entry, owner);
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
    return (
      inAdmittedStore(entry, owner.storePaths) &&
      (spawner === undefined || spawnedByParent) &&
      (!recordsBoth || recordedForParent) &&
      (spawnedByParent || recordedForParent)
    );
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
    live: [...runs].filter((entry) => entry.execution.status !== "terminal"),
    roots: [...runs].filter(ownsRoot),
  };
}
