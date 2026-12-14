import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { buildSubagentActiveDescendants } from "./subagent-active-descendants.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
} from "./subagent-child-owner-match.js";
import { isDeliveryTerminalForRequesterSettle } from "./subagent-delivery-state.js";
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

/** Lists runs of a requester chat, optionally scoped to a requester run. */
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
      (typeof lowerBound !== "number" || (entry.taskCreatedAt ?? entry.createdAt) >= lowerBound) &&
      (typeof upperBound !== "number" || (entry.taskCreatedAt ?? entry.createdAt) <= upperBound),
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
    // Interval-graph components are contiguous after sorting by spawn time.
    // Spawn time, rather than execution admission, keeps capacity-queued siblings together.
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
  /** Identity of published topology facts, shared by clock-specific views. */
  revision: object;
  /** Reuse prepared topology while leaving the captured view unchanged. */
  atTime(now: number): SubagentRunReadIndex<T>;
  /** Mutate this owner's topology; callers retire earlier views before applying changes. */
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
  /** Inclusive grace boundary; time-dependent facts are unchanged through this instant. */
  nextChangeAt(rootSessionKey: string, directOnly?: boolean): number;
  retainsChildRun(parentKey: string, childKey: string): boolean;
  hasUnendedRuns(rootSessionKey: string): boolean;
  countPendingDescendantRuns(
    rootSessionKey: string,
    options?: { excludeSettledDelivery?: boolean; childSessionKeys?: readonly string[] },
  ): number;
  hasDescendantRunAwaitingSettle(
    rootSessionKey: string,
    excludeRunId?: string,
    settledBefore?: number,
  ): boolean;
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
    // Compact facts resolve status through the captured resident owner, never acquire custody.
    const current = inMemoryDisplayByChildSessionKey.get(entry.childSessionKey.trim());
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

    const countDescendantRuns = (
      descendants: readonly string[],
      options?: {
        excludeRunId?: string;
        settledBefore?: number;
        excludeSettledDelivery?: boolean;
        stopAtFirst?: boolean;
      },
    ): number => {
      const excludedRunId = options?.excludeRunId?.trim();
      let count = 0;
      // Frozen topology arrays allocate iterator records; read their prepared keys directly.
      let index = 0;
      while (index < descendants.length) {
        const entry = latestRunsByChildSessionKey.get(descendants[index++]!)!;
        if (entry.runId === excludedRunId) {
          continue;
        }
        // Earlier delivery bookkeeping cannot block a later completion wave.
        // Traversal still visits this row's descendants, including live work.
        if (
          options?.settledBefore !== undefined &&
          hasSubagentRunEnded(entry) &&
          entry.execution.endedAt < options.settledBefore
        ) {
          continue;
        }
        const runPending = hasSubagentRunEnded(entry)
          ? typeof entry.cleanupCompletedAt !== "number" &&
            !(
              options?.excludeSettledDelivery === true &&
              isDeliveryTerminalForRequesterSettle(entry)
            )
          : isRetainedReadRun(entry, clock);
        if (runPending) {
          count += 1;
          if (options?.stopAtFirst === true) {
            return count;
          }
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
      const descendants = getDescendantKeys(root);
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
      const candidates = runsByChildSessionKey.get(root) ?? [];
      let position = 0;
      while (position < candidates.length) {
        next = Math.min(next, staleBoundary(candidates[position++]!, clock));
      }
      return next;
    };
    const countPendingDescendantRuns = (
      rootSessionKey: string,
      options?: { excludeSettledDelivery?: boolean; childSessionKeys?: readonly string[] },
    ) => {
      if (options?.childSessionKeys) {
        const descendants = new Set(getDescendantKeys(rootSessionKey.trim()));
        const scoped = options.childSessionKeys.filter((key) => descendants.has(key));
        return countDescendantRuns(
          [...new Set([...scoped, ...scoped.flatMap((key) => getDescendantKeys(key))])],
          options,
        );
      }
      // Admission follows delivery settlement while cleanup may still retain the result.
      return cachedDescendantCount(
        rootSessionKey,
        options?.excludeSettledDelivery
          ? admissionPendingDescendantCountBySessionKey
          : pendingDescendantCountBySessionKey,
        options,
      );
    };

    const hasDescendantRunAwaitingSettle = (
      rootSessionKey: string,
      excludeRunId?: string,
      settledBefore?: number,
    ): boolean =>
      countDescendantRuns(getDescendantKeys(rootSessionKey), {
        excludeRunId,
        settledBefore,
        excludeSettledDelivery: true,
        stopAtFirst: true,
      }) > 0;

    const listDescendantRunsForRequester = (rootSessionKey: string): T[] =>
      getDescendantKeys(rootSessionKey).map((key) => latestRunsByChildSessionKey.get(key)!);

    return {
      inputs,
      revision: topology.revision,
      atTime,
      patch,
      // Selection is captured; custody and elapsed runtime are current query facts.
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
  // Capture display classification; descendant queries inspect live owners at use time.
  const retainedReadRuns = new Set([...runs.values()].filter((entry) => isRetainedReadRun(entry)));
  return atTime(now, retainedReadRuns);
}

/**
 * Returns the latest-generation run for a child session.
 *
 * `matches` narrows the candidates before the generation comparison, so callers
 * that own a specific row class (a paused continuation target, say) select the
 * newest row of that class rather than the newest row overall. Without it a
 * sibling registered at a higher generation hides the row the caller owns.
 */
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

/** Admission prefers a retained active run, then the latest generation. */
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

/** Latest run for a record's child session, scoped to the owner that record captured. */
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
): SubagentRunReadIndex<T> {
  return buildSubagentRunReadIndexFromRuns({
    runs:
      requesterAgentId || requesterStorePath !== undefined || rootRunIds
        ? new Map(
            [...runs].filter(
              ([, entry]) =>
                entry.requesterSessionKey !== rootSessionKey ||
                ((!rootRunIds || rootRunIds.has(entry.runId)) &&
                  (!requesterAgentId || resolveRecordedRequester(entry) === requesterAgentId) &&
                  (requesterStorePath === undefined ||
                    (entry.requesterStorePath ?? null) === requesterStorePath)),
            ),
          )
        : runs,
  });
}

/**
 * True when any descendant below a root session has not reached a terminal
 * settle. Differs from the pending count in one way: a run whose final
 * delivery was suspended counts as settled — suspension is terminal for
 * automatic announce retries, so requester-drain decisions must not wait on it.
 */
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
