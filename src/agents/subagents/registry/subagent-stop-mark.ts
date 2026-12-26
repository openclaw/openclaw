import { isSystemEventStoreCurrent } from "../../../infra/system-event-ownership.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../../routing/session-key.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  matchesSubagentChildSessionIdentity,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isSameSubagentRunOwner,
  latestSubagentRun,
  type SubagentRunIdentity,
} from "./subagent-run-generation.js";

type TreeMember = Pick<
  SubagentRunRecord,
  | "runId"
  | "taskRunId"
  | "childSessionKey"
  | "controllerSessionKey"
  | "requesterSessionKey"
  | "requesterAgentId"
  | "requesterTurnRunId"
  | "completionRequesterSessionId"
  | "completionRequesterLifecycleRevision"
> &
  Partial<Pick<SubagentRunRecord, "controllerStorePath" | "requesterStorePath">>;

export type SubagentStopMark = {
  readonly accepted: boolean;
  readonly lifted: Promise<void>;
  isRoot(entry: Pick<SubagentRunIdentity, "runId" | "taskRunId">): boolean;
  covers(entry: TreeMember): boolean;
  keepsRunning(entry: TreeMember): boolean;
  addRoot(entry: SubagentRunRecord): void;
  accept(): void;
  lift(): void;
};

const marks = new Set<SubagentStopMark>();

function ownedByRootAgent(entry: TreeMember, root: { key: string; agentId?: string }): boolean {
  if (!root.agentId) {
    return true;
  }
  const owner = parseAgentSessionKey(root.key)?.agentId ?? entry.requesterAgentId;
  return owner !== undefined && normalizeAgentId(owner) === root.agentId;
}

export function markSubagentsStopping(
  roots: Iterable<SubagentRunRecord>,
  options: {
    exactRunSelection?: boolean;
    includeInteractive?: "root" | "all";
    ownsRoot?: (entry: SubagentRunRecord) => boolean;
    rootSession?: { key: string; agentId?: string };
  },
): SubagentStopMark {
  const taskId = (entry: Pick<SubagentRunIdentity, "runId" | "taskRunId">) =>
    entry.taskRunId ?? entry.runId;
  const ownsRoot = (entry: SubagentRunRecord) => options.ownsRoot?.(entry) !== false;
  const tasks = new Map([...roots].filter(ownsRoot).map((entry) => [taskId(entry), entry]));
  const lifted = createDeferredCore();
  let accepted = false;
  const isRoot: SubagentStopMark["isRoot"] = (entry) => tasks.has(taskId(entry));
  const keepsRunning: SubagentStopMark["keepsRunning"] = (entry) =>
    options.includeInteractive !== "all" && isDashboardSessionKey(entry.childSessionKey);
  const parentOf = (entry: TreeMember) => {
    const key = resolveControllerSessionKey(entry);
    if (key === entry.childSessionKey) {
      return undefined;
    }
    const agentId = parseAgentSessionKey(key)?.agentId ?? entry.requesterAgentId;
    const storePath = entry.controllerSessionKey?.trim()
      ? entry.controllerStorePath
      : entry.requesterStorePath;
    if (storePath !== undefined && !isSystemEventStoreCurrent(key, storePath, agentId)) {
      return undefined;
    }
    const spawner = entry.requesterTurnRunId
      ? subagentRuns.get(entry.requesterTurnRunId)
      : undefined;
    const isSpawner = (candidate: SubagentRunRecord) => isSameSubagentRunOwner(candidate, spawner);
    const requester = key === entry.requesterSessionKey &&
      entry.completionRequesterLifecycleRevision && {
        sessionId: entry.completionRequesterSessionId,
        lifecycleRevision: entry.completionRequesterLifecycleRevision,
      };
    const candidates = [...getSubagentRunsForChildSession(key, agentId)].filter((candidate) =>
      requester && candidate.childSessionIdentity?.lifecycleRevision
        ? matchesSubagentChildSessionIdentity(candidate, requester)
        : isSpawner(candidate),
    );
    const parent =
      candidates.find(isSpawner) ??
      (options.exactRunSelection ? undefined : latestSubagentRun(candidates));
    return parent &&
      !isDashboardSessionKey(parent.childSessionKey) &&
      resolveSubagentChildAuthority(parent).status !== "mismatch"
      ? parent
      : undefined;
  };
  const mark: SubagentStopMark = {
    get accepted() {
      return accepted;
    },
    lifted: lifted.promise,
    isRoot,
    covers: (entry) => {
      const visited = new Set<string>();
      let current: TreeMember | undefined = entry;
      while (current && !visited.has(current.runId)) {
        if (
          isRoot(current) ||
          (options.rootSession !== undefined &&
            resolveControllerSessionKey(current) === options.rootSession.key &&
            ownedByRootAgent(current, options.rootSession) &&
            !keepsRunning(current))
        ) {
          return true;
        }
        visited.add(current.runId);
        current = parentOf(current);
      }
      return false;
    },
    keepsRunning,
    addRoot: (entry) => tasks.set(taskId(entry), entry),
    accept: () => {
      for (const [task, root] of tasks) {
        const current = latestSubagentRun(
          getSubagentRunsForChildSession(root.childSessionKey, root.childAgentId),
          (entry) => taskId(entry) === task,
        );
        if (!ownsRoot(root) && !(current && ownsRoot(current))) {
          tasks.delete(task);
        }
      }
      accepted = true;
    },
    lift: () => {
      marks.delete(mark);
      lifted.resolve();
    },
  };
  marks.add(mark);
  return mark;
}

export function findSubagentStopMarks(entry: TreeMember): SubagentStopMark[] {
  return [...marks].filter((mark) => mark.covers(entry));
}

export function isSubagentStartStopped(entry: TreeMember): boolean {
  return findSubagentStopMarks(entry).some((mark) => mark.accepted);
}

export function isSubagentResumeStopped(entry: TreeMember): boolean {
  return findSubagentStopMarks(entry).some((mark) => mark.accepted && !mark.keepsRunning(entry));
}
