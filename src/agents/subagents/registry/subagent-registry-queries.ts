import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { buildSubagentActiveDescendants } from "./subagent-active-descendants.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
} from "./subagent-child-owner-match.js";
import { isSubagentResultSettled } from "./subagent-delivery-state.js";
import {
  buildSubagentRunReadTopology,
  resolveControllerSessionKey,
} from "./subagent-registry-read-topology.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  isSameSubagentRun,
  isSameSubagentTask,
  latestSubagentRun,
  recordLatestSubagentRun,
} from "./subagent-run-generation.js";
import {
  getSubagentRunStaleAt,
  hasSubagentRunEnded,
  isRetainedUnendedSubagentRun,
  isSubagentRunLive,
  isSubagentRunQueued,
  RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS,
  shouldKeepSubagentRunChildLink,
} from "./subagent-run-liveness.js";
import {
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
  isSubagentRunPausedForContinuation,
  resolveSubagentCollectorCompletion,
  resolveSubagentSessionStatus,
} from "./subagent-session-metrics.js";
import type { SubagentSessionReadLookup } from "./subagent-session-read-scope.js";

function readSessionDisplayFacts(entry: SubagentRunReadRecord | null, now: number) {
  if (!entry) {
    return null;
  }
  const identity: object = entry;
  return {
    identity,
    runId: entry.runId,
    swarmRunId: entry.swarmRunId,
    collectorStatus: resolveSubagentCollectorCompletion(entry)?.status,
    model: entry.model,
    ownerSessionKey: resolveControllerSessionKey(entry).trim() || undefined,
    active: isSubagentRunLive(entry) || isSubagentRunQueued(entry),
    paused: isSubagentRunPausedForContinuation(entry),
    status: resolveSubagentSessionStatus(entry),
    startedAt: getSubagentSessionStartedAt(entry),
    endedAt: entry.execution.endedAt,
    runtimeMs: getSubagentSessionRuntimeMs(entry, now),
    clock: Number.isFinite(entry.execution.endedAt) ? undefined : now,
    childLinkExpiresAt: hasSubagentRunEnded(entry)
      ? entry.execution.endedAt + RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS
      : Infinity,
    retainChildLink: shouldKeepSubagentRunChildLink(entry, { now }),
  };
}

export function listRunsForRequesterFromRuns(
  runs: Map<string, SubagentRunRecord>,
  requesterSessionKey: string,
  options?: {
    requesterRunId?: string;
    requesterAgentId?: string;
    requesterStorePath?: string | null;
  },
  candidates: Iterable<SubagentRunRecord> = runs.values(),
): SubagentRunRecord[] {
  const key = requesterSessionKey.trim();
  if (!key) {
    return [];
  }

  const requesterRunId = options?.requesterRunId?.trim();
  const requesterRun = requesterRunId ? runs.get(requesterRunId) : undefined;
  const requesterRunMatchesScope =
    requesterRun && requesterRun.childSessionKey === key ? requesterRun : undefined;
  const lowerBound =
    requesterRunMatchesScope?.taskCreatedAt ??
    requesterRunMatchesScope?.execution.startedAt ??
    requesterRunMatchesScope?.createdAt;
  const upperBound = requesterRunMatchesScope?.execution.endedAt;

  return [...candidates].filter(
    (entry) =>
      entry.requesterSessionKey === key &&
      (!options?.requesterAgentId ||
        resolveRecordedRequester(entry) === options.requesterAgentId) &&
      (options?.requesterStorePath === undefined ||
        (entry.requesterStorePath ?? null) === options.requesterStorePath) &&
      (typeof lowerBound !== "number" || (entry.taskCreatedAt ?? entry.createdAt) >= lowerBound) &&
      (typeof upperBound !== "number" || (entry.taskCreatedAt ?? entry.createdAt) <= upperBound),
  );
}

export function listRunsForControllerFromRuns<T extends SubagentRunReadRecord>(
  runs: ReadonlyMap<string, T> & {
    readLookup?: Pick<SubagentSessionReadLookup, "selectControllers">;
  },
  controllerSessionKey: string,
  controllerAgentId?: string,
): T[] {
  const key = controllerSessionKey.trim();
  if (!key) {
    return [];
  }
  const keyOwner = parseAgentSessionKey(key)?.agentId;
  const ids = runs.readLookup?.selectControllers(new Set([key]));
  const candidates = ids?.map((id) => runs.get(id)!) ?? [...runs.values()];
  return candidates.filter(
    (entry) =>
      resolveControllerSessionKey(entry) === key &&
      (!controllerAgentId || (keyOwner ?? entry.requesterAgentId) === controllerAgentId),
  );
}

export type SubagentRunReadIndex<T extends SubagentRunReadRecord = SubagentRunRecord> = {
  inputs: { runs: Map<string, T>; inMemoryRuns: Iterable<T> };
  revision: object;
  atTime(now: number): SubagentRunReadIndex<T>;
  patch(
    changes: ReadonlyMap<string, T | undefined>,
    inMemoryChanges: ReadonlyMap<string, T | undefined>,
    now?: number,
  ): SubagentRunReadIndex<T>;
  getSessionDisplayFacts(
    childSessionKey: string,
    now?: number,
  ): ReturnType<typeof readSessionDisplayFacts>;
  latestRunsByChildSessionKey: ReadonlyMap<string, T>;
  runsByChildSessionKey: ReadonlyMap<string, readonly T[]>;
  activeRequesterSessionKeys(): ReadonlySet<string>;
  activeChildRunDeadlines(): ReadonlyMap<string, number>;
  countActiveDescendantRuns(rootSessionKey: string): number;
  nextChangeAt(rootSessionKey: string, directOnly?: boolean): number;
  retainsChildRun(parentKey: string, childKey: string): boolean;
  hasUnendedRuns(rootSessionKey: string): boolean;
  countPendingDescendantRuns(
    rootSessionKey: string,
    options?: {
      excludeSettledDelivery?: boolean;
      requesterAgentId?: string;
    },
  ): number;
  hasDescendantRunAwaitingSettle(rootSessionKey: string): boolean;
  listDescendantRunsForRequester(rootSessionKey: string): T[];
  runsByControllerSessionKey: ReadonlyMap<string, readonly T[]>;
  swarmRunsByRequesterSessionKey: ReadonlyMap<string, readonly T[]>;
};

export type LatestSubagentRunReadIndex<T extends SubagentRunReadRecord = SubagentRunRecord> = {
  runsByChildSessionKey: ReadonlyMap<string, readonly T[]>;
  latestRunsByChildSessionKey: ReadonlyMap<string, T>;
  getLatestSubagentRun: (
    childSessionKey: string,
    childAgentId?: string,
    task?: Pick<T, "runId" | "taskRunId">,
  ) => T | null;
};

export function buildLatestSubagentRunReadIndexFromRuns<T extends SubagentRunReadRecord>(
  runs: Map<string, T>,
): LatestSubagentRunReadIndex<T> {
  const runsByChildSessionKey = new Map<string, T[]>();
  const latestRunsByChildSessionKey = new Map<string, T>();
  for (const entry of runs.values()) {
    const childSessionKey = entry.childSessionKey.trim();
    if (!childSessionKey) {
      continue;
    }
    const bucket = runsByChildSessionKey.get(childSessionKey) ?? [];
    bucket.push(entry);
    runsByChildSessionKey.set(childSessionKey, bucket);
    recordLatestSubagentRun(latestRunsByChildSessionKey, childSessionKey, entry);
  }
  return {
    runsByChildSessionKey,
    latestRunsByChildSessionKey,
    getLatestSubagentRun: (childSessionKey, childAgentId, task) => {
      const key = childSessionKey.trim();
      return (
        latestSubagentRun(
          runsByChildSessionKey.get(key) ?? [],
          (entry) =>
            (!task || isSameSubagentTask(entry, task)) &&
            matchesSubagentChildSessionOwner(
              { childSessionKey: key, childAgentId: entry.childAgentId },
              key,
              childAgentId,
            ),
        ) ?? null
      );
    },
  };
}

export function buildSubagentRunReadIndexFromRuns<T extends SubagentRunReadRecord>(params: {
  runs: Map<string, T>;
  inMemoryRuns?: Iterable<T>;
  now?: number;
  resolveRequesterAgentId?: (entry: T) => string | undefined;
}): SubagentRunReadIndex<T> {
  const { runs } = params;
  const now = params.now ?? Date.now();
  const topology = buildSubagentRunReadTopology(params);
  const {
    inputs,
    inMemoryDisplayByChildSessionKey,
    runsByChildSessionKey,
    latestRunsByChildSessionKey,
    runsByControllerSessionKey,
    swarmRunsByRequesterSessionKey,
    getDescendantKeys,
  } = topology;

  const isRetainedReadRun = (entry: T, clock = now): boolean => {
    if (isRetainedUnendedSubagentRun(entry, clock)) {
      return true;
    }
    if (hasSubagentRunEnded(entry)) {
      return false;
    }
    const current = topology.getInMemoryRun(entry);
    return (
      current !== undefined &&
      isSameSubagentRun(current, entry) &&
      isRetainedUnendedSubagentRun(current, clock)
    );
  };

  const active = buildSubagentActiveDescendants(
    latestRunsByChildSessionKey,
    inMemoryDisplayByChildSessionKey,
    isRetainedReadRun,
    now,
  );
  const staleBoundary = (entry: T, clock: number): number => {
    const staleAt = getSubagentRunStaleAt(entry);
    return staleAt >= clock ? staleAt : Infinity;
  };

  const atTime = (clock: number, captured?: ReadonlySet<T>): SubagentRunReadIndex<T> => {
    const descendantEntries = (sessionKey: string): readonly T[] =>
      getDescendantKeys(sessionKey).map((key) => latestRunsByChildSessionKey.get(key)!);
    const pendingDescendantCountBySessionKey = new Map<string, number>();
    const admissionPendingDescendantCountBySessionKey = new Map<string, number>();
    const displayByChildSessionKey = new Map<string, T | null>();
    const selectSessionDisplayRun = (childSessionKey: string): T | null => {
      const key = childSessionKey.trim();
      if (!key || !runsByChildSessionKey.has(key)) {
        return null;
      }
      if (displayByChildSessionKey.has(key)) {
        return displayByChildSessionKey.get(key) ?? null;
      }
      const selected =
        inMemoryDisplayByChildSessionKey.get(key) ??
        latestSubagentRun(
          runsByChildSessionKey.get(key) ?? [],
          (entry) => captured?.has(entry) ?? isRetainedReadRun(entry, clock),
        ) ??
        latestRunsByChildSessionKey.get(key) ??
        null;
      displayByChildSessionKey.set(key, selected);
      return selected;
    };

    const isPendingDescendant = (entry: T, excludeSettledDelivery: boolean): boolean => {
      if (!hasSubagentRunEnded(entry)) {
        return isRetainedReadRun(entry, clock);
      }
      return (
        typeof entry.cleanupCompletedAt !== "number" &&
        !(excludeSettledDelivery && isSubagentResultSettled(entry))
      );
    };

    const countDescendantRuns = (
      descendants: readonly T[],
      options?: { excludeSettledDelivery?: boolean },
    ): number => {
      let count = 0;
      let index = 0;
      while (index < descendants.length) {
        if (isPendingDescendant(descendants[index++]!, options?.excludeSettledDelivery === true)) {
          count += 1;
        }
      }
      return count;
    };

    const cachedDescendantCount = (
      rootSessionKey: string,
      counts: Map<string, number>,
      options?: { excludeSettledDelivery?: boolean },
    ): number => {
      const root = rootSessionKey.trim();
      const descendants = descendantEntries(root);
      if (!descendants.length) {
        return 0;
      }
      if (counts.has(root)) {
        return counts.get(root) ?? 0;
      }
      const count = countDescendantRuns(descendants, options);
      counts.set(root, count);
      return count;
    };

    const countActiveDescendantRuns = (rootSessionKey: string): number => {
      const root = rootSessionKey.trim();
      active.prepare(clock);
      return active.activeByRoot.get(root)?.count ?? 0;
    };
    const hasUnendedRuns = (rootSessionKey: string): boolean => {
      const root = rootSessionKey.trim();
      active.prepare(clock);
      return (
        (active.activeByRoot.get(root)?.dynamic.size ?? 0) > 0 ||
        (runsByChildSessionKey.get(root)?.some((entry) => !hasSubagentRunEnded(entry)) ?? false)
      );
    };
    const nextChangeAt = (rootSessionKey: string, directOnly = false): number => {
      const root = rootSessionKey.trim();
      let next = Infinity;
      if (!directOnly) {
        active.prepare(clock);
        next = active.activeByRoot.get(root)?.nextChange ?? Infinity;
      }
      for (const entry of runsByChildSessionKey.get(root) ?? []) {
        next = Math.min(next, staleBoundary(entry, clock));
      }
      return next;
    };
    const countPendingDescendantRuns = (
      rootSessionKey: string,
      options?: { excludeSettledDelivery?: boolean; requesterAgentId?: string },
    ) => {
      if (options?.requesterAgentId) {
        return countDescendantRuns(
          topology.getDescendantEntries(rootSessionKey, options.requesterAgentId),
          options,
        );
      }
      return cachedDescendantCount(
        rootSessionKey,
        options?.excludeSettledDelivery
          ? admissionPendingDescendantCountBySessionKey
          : pendingDescendantCountBySessionKey,
        options,
      );
    };

    const hasDescendantRunAwaitingSettle = (rootSessionKey: string): boolean =>
      descendantEntries(rootSessionKey).some((entry) => isPendingDescendant(entry, true));

    const listDescendantRunsForRequester = (rootSessionKey: string): T[] => [
      ...descendantEntries(rootSessionKey),
    ];

    return {
      inputs,
      revision: topology.revision,
      atTime,
      patch,
      getSessionDisplayFacts: (key, queryTime = clock) =>
        readSessionDisplayFacts(selectSessionDisplayRun(key), queryTime),
      latestRunsByChildSessionKey,
      runsByChildSessionKey,
      activeChildRunDeadlines: () => {
        active.prepare(clock);
        return active.activeChildDeadlines;
      },
      activeRequesterSessionKeys: () => {
        active.prepare(clock);
        return active.activeRequesters;
      },
      countActiveDescendantRuns,
      nextChangeAt,
      retainsChildRun(parentKey, childKey) {
        const child = latestRunsByChildSessionKey.get(childKey);
        return child?.requesterSessionKey === parentKey && isRetainedReadRun(child, clock);
      },
      hasUnendedRuns,
      countPendingDescendantRuns,
      hasDescendantRunAwaitingSettle,
      listDescendantRunsForRequester,
      runsByControllerSessionKey,
      swarmRunsByRequesterSessionKey,
    };
  };
  function patch(
    changes: ReadonlyMap<string, T | undefined>,
    inMemoryChanges: ReadonlyMap<string, T | undefined>,
    clock = Date.now(),
  ): SubagentRunReadIndex<T> {
    const { affected, membershipChanged } = topology.patch(changes, inMemoryChanges);
    active.patch(affected, membershipChanged);
    return atTime(clock);
  }
  const retainedReadRuns = new Set([...runs.values()].filter((entry) => isRetainedReadRun(entry)));
  return atTime(now, retainedReadRuns);
}

export function getLatestSubagentRunByChildSessionKeyFromRuns<T extends SubagentRunReadRecord>(
  runs: Map<string, T> | Iterable<T>,
  childSessionKey: string,
  matches?: (entry: T) => boolean,
  childAgentId?: string,
): T | undefined {
  const key = childSessionKey.trim();
  if (!key) {
    return undefined;
  }
  return latestSubagentRun(
    runs instanceof Map ? runs.values() : runs,
    (entry) =>
      matchesSubagentChildSessionOwner(entry, key, childAgentId) && (!matches || matches(entry)),
  );
}

export function getSubagentRunByChildSessionKeyFromRuns<T extends SubagentRunReadRecord>(
  runs: Map<string, T>,
  childSessionKey: string,
  childAgentId?: string,
  liveRuns?: ReadonlyMap<string, SubagentRunRecord>,
): T | null {
  return (
    getLatestSubagentRunByChildSessionKeyFromRuns(
      runs,
      childSessionKey,
      (entry) => {
        const live = liveRuns?.get(entry.runId);
        return isRetainedUnendedSubagentRun(live && isSameSubagentRun(live, entry) ? live : entry);
      },
      childAgentId,
    ) ??
    getLatestSubagentRunByChildSessionKeyFromRuns(runs, childSessionKey, undefined, childAgentId) ??
    null
  );
}

export function getLatestSubagentRunForChild(
  runs: Map<string, SubagentRunRecord> | Iterable<SubagentRunRecord>,
  child: Pick<SubagentRunRecord, "childSessionKey" | "childAgentId">,
): SubagentRunRecord | undefined {
  return getLatestSubagentRunByChildSessionKeyFromRuns(
    runs,
    child.childSessionKey,
    undefined,
    child.childAgentId,
  );
}

export function shouldIgnorePostCompletionAnnounceForSessionFromRuns(
  runs: Map<string, SubagentRunRecord>,
  childSessionKey: string,
  childAgentId?: string,
): boolean {
  const latest = getLatestSubagentRunForChild(runs, { childSessionKey, childAgentId });
  return Boolean(
    latest &&
    latest.spawnMode !== "session" &&
    typeof latest.execution.endedAt === "number" &&
    typeof latest.cleanupCompletedAt === "number" &&
    latest.cleanupCompletedAt >= latest.execution.endedAt,
  );
}

export function listSwarmRunsForGroupFromRuns<T extends SubagentRunReadRecord>(
  runs: Map<string, T>,
  groupId: string,
  requesterSessionKey?: string,
  requesterAgentId?: string,
): T[] {
  const key = groupId.trim();
  const requesterKey = requesterSessionKey?.trim();
  return [...runs.values()].filter(
    (entry) =>
      entry.collect === true &&
      entry.groupId === key &&
      (!requesterKey ||
        (entry.swarmRequesterSessionKey ?? entry.requesterSessionKey) === requesterKey) &&
      (!requesterAgentId || resolveRecordedRequester(entry) === requesterAgentId),
  );
}

export function hasDescendantRunAwaitingSettleFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
): boolean {
  return buildSubagentRunReadIndexFromRuns({ runs }).hasDescendantRunAwaitingSettle(rootSessionKey);
}

export function listDescendantRunsForRequesterFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
): SubagentRunRecord[] {
  return buildSubagentRunReadIndexFromRuns({ runs }).listDescendantRunsForRequester(rootSessionKey);
}

export function resolveSwarmWaitOwnerSessionKeys(
  getRunsForChildSession: (
    childSessionKey: string,
    childAgentId?: string,
  ) => Iterable<SubagentRunRecord>,
  requesterSessionKey: string,
  requesterAgentId?: string,
): string[] {
  const ownerSessionKeys: string[] = [];
  const visited: Array<{ childSessionKey: string; childAgentId?: string }> = [];
  let currentSessionKey = requesterSessionKey.trim();
  let currentAgentId = requesterAgentId;
  while (
    currentSessionKey &&
    !visited.some((entry) =>
      matchesSubagentChildSessionOwner(entry, currentSessionKey, currentAgentId),
    )
  ) {
    visited.push({ childSessionKey: currentSessionKey, childAgentId: currentAgentId });
    ownerSessionKeys.push(currentSessionKey);
    const latestOwner = latestSubagentRun(
      getRunsForChildSession(currentSessionKey, currentAgentId),
    );
    currentSessionKey =
      latestOwner?.controllerSessionKey?.trim() || latestOwner?.requesterSessionKey.trim() || "";
    currentAgentId =
      parseAgentSessionKey(currentSessionKey)?.agentId ?? latestOwner?.requesterAgentId;
  }
  return ownerSessionKeys;
}
