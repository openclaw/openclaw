import { isSystemEventStoreCurrent } from "../../../infra/system-event-ownership.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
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
  isWakeCovered(entry: TreeMember): boolean;
  keepsRunning(entry: TreeMember): boolean;
  addRoot(entry: SubagentRunRecord): void;
  accept(): void;
  lift(): void;
};

const marks = new Set<SubagentStopMark>();

export function markSubagentsStopping(
  roots: Iterable<SubagentRunRecord>,
  options: {
    exactRunSelection?: boolean;
    includeInteractive?: "root" | "all";
    ownsRoot?: (entry: SubagentRunRecord) => boolean;
    isWakeOnlyRoot?: (entry: SubagentRunRecord) => boolean;
    isRootCurrent?: (
      root: SubagentRunRecord,
      entry?: Pick<SubagentRunIdentity, "runId" | "taskRunId">,
    ) => boolean;
  },
): SubagentStopMark {
  const taskId = (entry: Pick<SubagentRunIdentity, "runId" | "taskRunId">) =>
    entry.taskRunId ?? entry.runId;
  const ownsRoot = (entry: SubagentRunRecord) => options.ownsRoot?.(entry) !== false;
  const rootCurrent = (
    root: SubagentRunRecord,
    entry?: Pick<SubagentRunIdentity, "runId" | "taskRunId">,
  ) => options.isRootCurrent?.(root, entry) !== false;
  const tasks = new Map(
    [...roots]
      .filter((entry) => ownsRoot(entry) && rootCurrent(entry, entry))
      .map((entry) => [taskId(entry), entry]),
  );
  const lifted = createDeferredCore();
  let accepted = false;
  const isRoot: SubagentStopMark["isRoot"] = (entry) => {
    const root = tasks.get(taskId(entry));
    return root !== undefined && rootCurrent(root, entry);
  };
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
    const spawnerParent = candidates.find(isSpawner);
    const parent =
      spawnerParent ?? (options.exactRunSelection ? undefined : latestSubagentRun(candidates));
    return parent &&
      !isDashboardSessionKey(parent.childSessionKey) &&
      resolveSubagentChildAuthority(parent).status !== "mismatch"
      ? { parent, exact: spawnerParent !== undefined }
      : undefined;
  };
  const findCoveringRoot = (entry: TreeMember) => {
    const visited = new Set<string>();
    let current: TreeMember | undefined = entry;
    let exactLineage = true;
    while (current && !visited.has(current.runId)) {
      const root = tasks.get(taskId(current));
      if (root && rootCurrent(root, current) && (exactLineage || !options.isWakeOnlyRoot?.(root))) {
        return root;
      }
      visited.add(current.runId);
      const link = parentOf(current);
      if (!link) {
        return undefined;
      }
      exactLineage &&= link.exact;
      current = link.parent;
    }
    return undefined;
  };
  const mark: SubagentStopMark = {
    get accepted() {
      return accepted;
    },
    lifted: lifted.promise,
    isRoot,
    covers: (entry) => findCoveringRoot(entry) !== undefined,
    isWakeCovered: (entry) => {
      const root = findCoveringRoot(entry);
      return Boolean(root && options.isWakeOnlyRoot?.(root));
    },
    keepsRunning,
    addRoot: (entry) => tasks.set(taskId(entry), entry),
    accept: () => {
      for (const [task, root] of tasks) {
        const current = latestSubagentRun(
          getSubagentRunsForChildSession(root.childSessionKey, root.childAgentId),
          (entry) => taskId(entry) === task,
        );
        if (!rootCurrent(root) || (!ownsRoot(root) && !(current && ownsRoot(current)))) {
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
