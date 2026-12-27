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

export function collectSessionSubagentTree(session: SubagentOwnerSession) {
  const keys = new Set([session.key]);
  const runs = new Set<SubagentRunRecord>();
  const spawnedInTree = (entry: SubagentRunRecord) => {
    const spawner = entry.requesterTurnRunId
      ? subagentRuns.get(entry.requesterTurnRunId)
      : undefined;
    return spawner === undefined || runs.has(spawner);
  };
  const belongs = (entry: SubagentRunRecord) =>
    isOwnedBySession(entry, session) ||
    (resolveControllerSessionKey(entry) !== session.key &&
      keys.has(resolveControllerSessionKey(entry)) &&
      spawnedInTree(entry));
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of subagentRuns.values()) {
      if (!runs.has(entry) && belongs(entry) && !isDashboardSessionKey(entry.childSessionKey)) {
        runs.add(entry);
        keys.add(entry.childSessionKey);
        grew = true;
      }
    }
  }
  const live = [...runs].filter((entry) => entry.execution.status !== "terminal");
  return {
    runs,
    live,
    roots: [...runs].filter((entry) => resolveControllerSessionKey(entry) === session.key),
  };
}
