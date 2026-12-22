import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { buildSubagentActiveDescendants } from "./subagent-active-descendants.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
  resolveSubagentSessionAddress,
  resolveRecordedRequester,
} from "./subagent-child-owner-match.js";
import {
  isDeliverySuspendedUnbound,
  isDeliveryTerminalForRequesterSettle,
} from "./subagent-delivery-state.js";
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
    requesterRunMatchesScope?.execution.startedAt ?? requesterRunMatchesScope?.createdAt;
  const upperBound = requesterRunMatchesScope?.execution.endedAt;

  return [...candidates].filter(
    (entry) =>
      entry.requesterSessionKey === key &&
      (!options?.requesterAgentId ||
        resolveRecordedRequester(entry) === options.requesterAgentId) &&
      (options?.requesterStorePath === undefined ||
        (entry.requesterStorePath ?? null) === options.requesterStorePath) &&
      // A child bound to its requester turn belongs to that turn, whatever its creation time.
      (entry.requesterTurnRunId?.trim() && requesterRunId
        ? entry.requesterTurnRunId.trim() === requesterRunId
        : (typeof lowerBound !== "number" ||
            (entry.taskCreatedAt ?? entry.createdAt) >= lowerBound) &&
          (typeof upperBound !== "number" ||
            (entry.taskCreatedAt ?? entry.createdAt) <= upperBound)),
  );
}

export function selectConnectedSettledSubagentWave(
  candidates: readonly SubagentRunRecord[],
  settledEntry: SubagentRunRecord,
): SubagentRunRecord[] {
  const targetIndex = candidates.findIndex((entry) => entry.runId === settledEntry.runId);
  const target = candidates[targetIndex];
  if (!target) {
    return [];
  }

  const sorted = candidates
    .map((entry, originalIndex) => ({
      entry,
      originalIndex,
      endedAt:
        typeof entry.execution.endedAt === "number"
          ? entry.execution.endedAt
          : Number.MAX_SAFE_INTEGER,
    }))
    .toSorted(
      (a, b) =>
        a.entry.createdAt - b.entry.createdAt ||
        a.endedAt - b.endedAt ||
        a.originalIndex - b.originalIndex,
    );
  let componentStart = 0;
  let componentLength = 0;
  let componentEnd = 0;
  let containsTarget = false;
  for (const next of sorted) {
    if (componentLength > 0 && next.entry.createdAt > componentEnd) {
      if (containsTarget) {
        break;
      }
      componentStart += componentLength;
      componentLength = 0;
    }
    componentEnd = componentLength === 0 ? next.endedAt : Math.max(componentEnd, next.endedAt);
    componentLength += 1;
    containsTarget ||= next.originalIndex === targetIndex;
  }
  const component = sorted
    .slice(componentStart, componentStart + componentLength)
    .filter((item) => item.originalIndex !== targetIndex)
    .toSorted((a, b) => a.originalIndex - b.originalIndex);
  return [target, ...component.map((item) => item.entry)];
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
      childSessionKeys?: readonly string[];
      requesterAgentId?: string;
    },
  ): number;
  hasDescendantRunAwaitingSettle(
    rootSessionKey: string,
    excludeRunId?: string,
    settledBefore?: number,
  ): boolean;
  readDescendantSettleFacts(
    rootSessionKey: string,
    excludeRunId: string,
    settledBefore: number,
  ): { unsettled: boolean; active: number; latestEnd: number };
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
  requesterScope?: { sessionKey: string; agentId: string };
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
    const scopedOwner = (sessionKey: string) =>
      params.requesterScope &&
      resolveSubagentSessionAddress(
        params.requesterScope.sessionKey,
        params.requesterScope.agentId,
      ) === resolveSubagentSessionAddress(sessionKey, params.requesterScope.agentId)
        ? params.requesterScope.agentId
        : undefined;
    const descendantEntries = (sessionKey: string): readonly T[] => {
      const owner = scopedOwner(sessionKey);
      return owner
        ? topology.getDescendantEntries(sessionKey, owner)
        : getDescendantKeys(sessionKey).map((key) => latestRunsByChildSessionKey.get(key)!);
    };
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

    const isPendingDescendant = (
      entry: T,
      excludeSettledDelivery: boolean,
      excludedRunId?: string,
      settledBefore?: number,
    ): boolean => {
      if (entry.runId === excludedRunId) {
        return false;
      }
      if (!hasSubagentRunEnded(entry)) {
        return isRetainedReadRun(entry, clock);
      }
      return (
        (settledBefore === undefined || !(entry.execution.endedAt < settledBefore)) &&
        typeof entry.cleanupCompletedAt !== "number" &&
        // Continuation: no session at its recorded requester key waits on this outcome.
        !isDeliverySuspendedUnbound(entry) &&
        !(excludeSettledDelivery && isDeliveryTerminalForRequesterSettle(entry))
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
      if (scopedOwner(root)) {
        return descendantEntries(root).filter((entry) => isRetainedReadRun(entry, clock)).length;
      }
      active.prepare(clock);
      return active.activeByRoot.get(root)?.count ?? 0;
    };
    const hasUnendedRuns = (rootSessionKey: string): boolean => {
      const root = rootSessionKey.trim();
      const owner = scopedOwner(root);
      if (owner) {
        return (
          countActiveDescendantRuns(root) > 0 ||
          (runsByChildSessionKey
            .get(root)
            ?.some(
              (entry) =>
                resolveSubagentChildAgentId(entry) === owner && !hasSubagentRunEnded(entry),
            ) ??
            false)
        );
      }
      active.prepare(clock);
      return (
        (active.activeByRoot.get(root)?.dynamic.size ?? 0) > 0 ||
        (runsByChildSessionKey.get(root)?.some((entry) => !hasSubagentRunEnded(entry)) ?? false)
      );
    };
    const nextChangeAt = (rootSessionKey: string, directOnly = false): number => {
      const root = rootSessionKey.trim();
      let next = Infinity;
      const owner = scopedOwner(root);
      if (owner && !directOnly) {
        for (const entry of descendantEntries(root)) {
          next = Math.min(next, staleBoundary(entry, clock));
        }
      } else if (!directOnly) {
        active.prepare(clock);
        next = active.activeByRoot.get(root)?.nextChange ?? Infinity;
      }
      const candidates = (runsByChildSessionKey.get(root) ?? []).filter(
        (entry) => !owner || resolveSubagentChildAgentId(entry) === owner,
      );
      let position = 0;
      while (position < candidates.length) {
        next = Math.min(next, staleBoundary(candidates[position++]!, clock));
      }
      return next;
    };
    const countPendingDescendantRuns = (
      rootSessionKey: string,
      options?: {
        excludeSettledDelivery?: boolean;
        childSessionKeys?: readonly string[];
        requesterAgentId?: string;
      },
    ) => {
      const owner = options?.requesterAgentId ?? scopedOwner(rootSessionKey);
      if (owner) {
        let descendants = topology.getDescendantEntries(rootSessionKey, owner);
        if (options?.childSessionKeys) {
          const selected = new Map<string, T>();
          for (const entry of descendants) {
            const childOwner = resolveSubagentChildAgentId(entry);
            const childKey = resolveSubagentSessionAddress(entry.childSessionKey, childOwner);
            if (
              !options.childSessionKeys.some(
                (key) => resolveSubagentSessionAddress(key, childOwner) === childKey,
              )
            ) {
              continue;
            }
            selected.set(entry.runId, entry);
            if (childOwner) {
              for (const nested of topology.getDescendantEntries(
                entry.childSessionKey,
                childOwner,
              )) {
                selected.set(nested.runId, nested);
              }
            }
          }
          descendants = [...selected.values()];
        }
        return countDescendantRuns(descendants, options);
      }
      if (options?.childSessionKeys) {
        const descendants = new Set(getDescendantKeys(rootSessionKey.trim()));
        const scoped = options.childSessionKeys.filter((key) => descendants.has(key));
        return countDescendantRuns(
          [...new Set([...scoped, ...scoped.flatMap((key) => getDescendantKeys(key))])].map((key) =>
            latestRunsByChildSessionKey.get(key)!,
          ),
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

    const someDescendantEntry = (rootSessionKey: string, predicate: (entry: T) => boolean) => {
      const owner = scopedOwner(rootSessionKey);
      return owner
        ? topology.someDescendantEntry(rootSessionKey, owner, predicate)
        : getDescendantKeys(rootSessionKey).some((key) =>
            predicate(latestRunsByChildSessionKey.get(key)!),
          );
    };

    const hasDescendantRunAwaitingSettle = (
      rootSessionKey: string,
      excludeRunId?: string,
      settledBefore?: number,
    ): boolean => {
      const excluded = excludeRunId?.trim();
      return someDescendantEntry(rootSessionKey, (entry) =>
        isPendingDescendant(entry, true, excluded, settledBefore),
      );
    };

    const readDescendantSettleFacts = (
      rootSessionKey: string,
      excludeRunId: string,
      settledBefore: number,
    ) => {
      const excluded = excludeRunId.trim();
      const owner = scopedOwner(rootSessionKey);
      let unsettled = false;
      let activeCount = owner ? 0 : countActiveDescendantRuns(rootSessionKey);
      let latestEnd = -Infinity;
      someDescendantEntry(rootSessionKey, (entry) => {
        unsettled ||= isPendingDescendant(entry, true, excluded, settledBefore);
        if (owner && isRetainedReadRun(entry, clock)) {
          activeCount++;
        }
        if (activeCount === 0) {
          latestEnd = Math.max(latestEnd, entry.execution.endedAt ?? 0);
        }
        return !owner && unsettled && activeCount > 0;
      });
      return { unsettled, active: activeCount, latestEnd };
    };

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
        if (scopedOwner(parentKey)) {
          return descendantEntries(parentKey).some(
            (entry) =>
              resolveSubagentSessionAddress(
                entry.childSessionKey,
                resolveSubagentChildAgentId(entry),
              ) === resolveSubagentSessionAddress(childKey, resolveSubagentChildAgentId(entry)) &&
              resolveSubagentSessionAddress(entry.requesterSessionKey, scopedOwner(parentKey)) ===
                resolveSubagentSessionAddress(parentKey, scopedOwner(parentKey)) &&
              isRetainedReadRun(entry, clock),
          );
        }
        const child = latestRunsByChildSessionKey.get(childKey);
        return child?.requesterSessionKey === parentKey && isRetainedReadRun(child, clock);
      },
      hasUnendedRuns,
      countPendingDescendantRuns,
      hasDescendantRunAwaitingSettle,
      readDescendantSettleFacts,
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

export function buildScopedSubagentRunReadIndexFromRuns<T extends SubagentRunReadRecord>(
  runs: Map<string, T>,
  rootSessionKey: string,
  requesterAgentId?: string,
  requesterStorePath?: string | null,
  rootRunIds?: ReadonlySet<string>,
  options?: {
    inMemoryRuns?: Iterable<T>;
    now?: number;
    resolveRequesterAgentId?: (entry: T) => string | undefined;
  },
): SubagentRunReadIndex<T> {
  const scoped = Boolean(requesterAgentId || requesterStorePath !== undefined || rootRunIds);
  const resolveRequesterAgentId = options?.resolveRequesterAgentId ?? resolveRecordedRequester;
  const rootKey = resolveSubagentSessionAddress(rootSessionKey, requesterAgentId);
  const inScope = (entry: T) =>
    resolveSubagentSessionAddress(entry.requesterSessionKey, resolveRequesterAgentId(entry)) !==
      resolveSubagentSessionAddress(rootKey, requesterAgentId ?? resolveRequesterAgentId(entry)) ||
    ((!rootRunIds || rootRunIds.has(entry.runId)) &&
      (!requesterAgentId || resolveRequesterAgentId(entry) === requesterAgentId) &&
      (requesterStorePath === undefined ||
        (entry.requesterStorePath ?? null) === requesterStorePath));
  return buildSubagentRunReadIndexFromRuns({
    ...options,
    ...(requesterAgentId
      ? { requesterScope: { sessionKey: rootSessionKey.trim(), agentId: requesterAgentId } }
      : {}),
    runs: scoped ? new Map([...runs].filter(([, entry]) => inScope(entry))) : runs,
    ...(options?.inMemoryRuns
      ? {
          inMemoryRuns: scoped
            ? Array.from(options.inMemoryRuns).filter(inScope)
            : options.inMemoryRuns,
        }
      : {}),
  });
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
