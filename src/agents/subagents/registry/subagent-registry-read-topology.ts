import {
  resolveRecordedRequester,
  resolveSubagentSessionAddress,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import {
  compareSubagentRunGeneration,
  latestSubagentRun,
  recordLatestSubagentRun,
} from "./subagent-run-generation.js";

const NO_DESCENDANTS: readonly never[] = Object.freeze([]);

type RunMembership = {
  keys: string[];
  snapshotPosition: number | undefined;
  controllerPosition: number | undefined;
  swarmPosition: number | undefined;
  memoryPosition: number | undefined;
  memoryChildKey: string | undefined;
};
type PositionKey = Exclude<keyof RunMembership, "keys" | "memoryChildKey">;

function updateIndex<T>(index: Map<string, T>, key: string, value: T | undefined): void {
  if (value === undefined) {
    index.delete(key);
  } else {
    index.set(key, value);
  }
}

export function resolveControllerSessionKey(
  entry: Pick<SubagentRunReadRecord, "controllerSessionKey" | "requesterSessionKey">,
): string {
  return entry.controllerSessionKey?.trim() || entry.requesterSessionKey;
}

export function buildSubagentRunReadTopology<T extends SubagentRunReadRecord>(params: {
  runs: Map<string, T>;
  inMemoryRuns?: Iterable<T>;
  resolveRequesterAgentId?: (entry: T) => string | undefined;
}) {
  const { runs } = params;
  const resolveRequesterAgentId = params.resolveRequesterAgentId ?? resolveRecordedRequester;
  const inMemoryDisplayByChildSessionKey = new Map<string, T>();
  const runsByChildSessionKey = new Map<string, T[]>();
  const latestRunsByChildSessionKey = new Map<string, T>();
  const runsByControllerSessionKey = new Map<string, T[]>();
  const swarmRunsByRequesterSessionKey = new Map<string, T[]>();
  const latestRunByRequesterAndChildSessionKey = new Map<string, Map<string, T>>();
  const descendantsBySessionKey = new Map<string, readonly string[]>();
  const ownedDescendants = new Map<string, readonly T[]>();
  let ownedChildren: Map<string, T[]> | undefined;
  const ownerKey = (sessionKey: string, agentId: string | undefined) =>
    JSON.stringify([agentId ?? null, resolveSubagentSessionAddress(sessionKey, agentId)]);
  const childHistoryKey = (entry: T) => {
    const agentId = resolveSubagentChildAgentId(entry);
    return JSON.stringify([
      agentId ?? null,
      entry.childSessionKey,
      ...(agentId ? [] : [entry.runId]),
    ]);
  };
  let revision = {};
  const snapshotRunsByChildSessionKey = new Map<string, T[]>();
  const memoryRunsByChildSessionKey = new Map<string, T[]>();
  const memberships = new Map<string, RunMembership>();
  const membershipFor = (runId: string): RunMembership => {
    let membership = memberships.get(runId);
    if (!membership) {
      membership = {
        keys: [],
        snapshotPosition: undefined,
        controllerPosition: undefined,
        swarmPosition: undefined,
        memoryPosition: undefined,
        memoryChildKey: undefined,
      };
      memberships.set(runId, membership);
    }
    return membership;
  };
  const groupingKeys = (entry: T) => [
    entry.childSessionKey.trim(),
    resolveControllerSessionKey(entry),
    entry.collect && entry.groupId ? (entry.swarmRequesterSessionKey ?? "") : "",
    entry.requesterSessionKey,
  ];
  const updateBucket = (
    index: Map<string, T[]>,
    positionKey: PositionKey,
    key: string,
    runId: string,
    entry?: T,
  ) => {
    if (!key) {
      return;
    }
    let rows = index.get(key) ?? [];
    if (index === snapshotRunsByChildSessionKey && runsByChildSessionKey.get(key) === rows) {
      rows = rows.slice();
    }
    const membership = membershipFor(runId);
    const position = membership[positionKey];
    if (position !== undefined) {
      if (entry) {
        rows[position] = entry;
      } else {
        rows.splice(position, 1);
        membership[positionKey] = undefined;
        for (let next = position; next < rows.length; next++) {
          memberships.get(rows[next]!.runId)![positionKey] = next;
        }
      }
    } else if (entry) {
      membership[positionKey] = rows.length;
      rows.push(entry);
    }
    updateIndex(index, key, rows.length ? rows : undefined);
  };

  const inputs = {
    runs,
    inMemoryRuns: new Set<T>(),
  };
  const groups = [
    [snapshotRunsByChildSessionKey, "snapshotPosition"],
    [runsByControllerSessionKey, "controllerPosition"],
    [swarmRunsByRequesterSessionKey, "swarmPosition"],
  ] as const;
  function patch(
    changes: ReadonlyMap<string, T | undefined>,
    inMemoryChanges: ReadonlyMap<string, T | undefined>,
  ): { affected: Iterable<string>; membershipChanged: boolean } {
    revision = {};
    ownedChildren = undefined;
    ownedDescendants.clear();
    let membershipChanged = false;
    const affected = new Map<string, Set<string>>();
    const touch = (child: string) => {
      if (child && !affected.has(child)) {
        affected.set(
          child,
          new Set(
            (snapshotRunsByChildSessionKey.get(child) ?? []).map(
              (entry) => memberships.get(entry.runId)?.keys[3] ?? entry.requesterSessionKey,
            ),
          ),
        );
      }
    };
    for (const [runId, entry] of changes) {
      const membership = membershipFor(runId);
      const previous = membership.keys;
      const next = entry ? groupingKeys(entry) : [];
      const previousPosition = membership.snapshotPosition;
      const observed =
        previousPosition === undefined
          ? undefined
          : snapshotRunsByChildSessionKey.get(previous[0] ?? "")?.[previousPosition];
      if (
        !observed ||
        !entry ||
        compareSubagentRunGeneration(observed, entry) !== 0 ||
        previous.some((key, position) => key !== next[position])
      ) {
        descendantsBySessionKey.clear();
        membershipChanged = true;
      }
      touch(previous[0] ?? "");
      touch(next[0] ?? "");
      groups.forEach(([index, positionKey], position) => {
        if (previous[position] && previous[position] !== next[position]) {
          updateBucket(index, positionKey, previous[position], runId);
        }
        updateBucket(index, positionKey, next[position] ?? "", runId, entry);
      });
      membership.keys = next;
      if (entry) {
        if (changes !== runs) {
          runs.set(runId, entry);
        }
      } else {
        runs.delete(runId);
        if (membership.memoryChildKey === undefined) {
          memberships.delete(runId);
        }
      }
    }
    for (const [runId, entry] of inMemoryChanges) {
      const membership = membershipFor(runId);
      const previous = membership.memoryChildKey ?? "";
      const next = entry?.childSessionKey.trim() ?? "";
      touch(previous);
      touch(next);
      if (previous !== next) {
        updateBucket(memoryRunsByChildSessionKey, "memoryPosition", previous, runId);
      }
      updateBucket(memoryRunsByChildSessionKey, "memoryPosition", next, runId, entry);
      membership.memoryChildKey = entry ? next : undefined;
      if (!entry && !membership.keys.length) {
        memberships.delete(runId);
      }
    }
    for (const [child, previousRequesters] of affected) {
      const rows = snapshotRunsByChildSessionKey.get(child) ?? [];
      const memory = latestSubagentRun(memoryRunsByChildSessionKey.get(child) ?? []);
      const latest = latestSubagentRun(rows);
      const previousMemory = inMemoryDisplayByChildSessionKey.get(child);
      if (previousMemory !== memory) {
        if (previousMemory) {
          inputs.inMemoryRuns.delete(previousMemory);
        }
        if (memory) {
          inputs.inMemoryRuns.add(memory);
        }
      }
      for (const [index, entry] of [
        [inMemoryDisplayByChildSessionKey, memory],
        [latestRunsByChildSessionKey, latest],
      ] as const) {
        updateIndex(index, child, entry);
      }
      const candidates = memory && !rows.includes(memory) ? [...rows, memory] : rows;
      if (candidates !== rows && runsByChildSessionKey.get(child) === rows) {
        snapshotRunsByChildSessionKey.set(child, rows.slice());
      }
      updateIndex(runsByChildSessionKey, child, candidates.length ? candidates : undefined);
      const byRequester = new Map<string, T>();
      for (const row of rows) {
        if (row.requesterSessionKey) {
          recordLatestSubagentRun(byRequester, row.requesterSessionKey, row);
        }
      }
      for (const requester of new Set([...previousRequesters, ...byRequester.keys()])) {
        const children =
          latestRunByRequesterAndChildSessionKey.get(requester) ?? new Map<string, T>();
        const entry = byRequester.get(requester);
        updateIndex(children, child, entry);
        updateIndex(
          latestRunByRequesterAndChildSessionKey,
          requester,
          children.size ? children : undefined,
        );
      }
    }
    return { affected: affected.keys(), membershipChanged };
  }
  patch(runs, new Map(Array.from(params.inMemoryRuns ?? [], (entry) => [entry.runId, entry])));
  function getDescendantKeys(rootSessionKey: string): readonly string[] {
    const root = rootSessionKey.trim();
    if (!latestRunByRequesterAndChildSessionKey.has(root)) {
      return NO_DESCENDANTS;
    }
    const cached = descendantsBySessionKey.get(root);
    if (cached) {
      return cached;
    }
    const pending = [root];
    const visited = new Set(pending);
    for (const requester of pending) {
      for (const [childSessionKey, entry] of latestRunByRequesterAndChildSessionKey.get(
        requester,
      ) ?? []) {
        if (latestRunsByChildSessionKey.get(childSessionKey) !== entry) {
          continue;
        }
        if (!visited.has(childSessionKey)) {
          visited.add(childSessionKey);
          pending.push(childSessionKey);
        }
      }
    }
    const descendants = Object.freeze(pending.slice(1));
    descendantsBySessionKey.set(root, descendants);
    return descendants;
  }

  function getOwnedChildren() {
    if (ownedChildren) {
      return ownedChildren;
    }
    const latest = new Map<string, T>();
    const memory = new Map<string, T>();
    for (const [buckets, target] of [
      [snapshotRunsByChildSessionKey, latest],
      [memoryRunsByChildSessionKey, memory],
    ] as const) {
      for (const entries of buckets.values()) {
        for (const entry of entries) {
          recordLatestSubagentRun(target, childHistoryKey(entry), entry);
        }
      }
    }
    for (const [key, entry] of memory) {
      latest.set(key, entry);
    }
    const children = new Map<string, T[]>();
    for (const entry of latest.values()) {
      const key = ownerKey(entry.requesterSessionKey, resolveRequesterAgentId(entry));
      const entries = children.get(key) ?? [];
      entries.push(entry);
      children.set(key, entries);
    }
    return (ownedChildren = children);
  }

  function someDescendantEntry(
    rootSessionKey: string,
    rootAgentId: string,
    predicate: (entry: T) => boolean,
  ): boolean {
    const root = ownerKey(rootSessionKey, rootAgentId);
    const cached = ownedDescendants.get(root);
    if (cached) {
      return cached.some(predicate);
    }
    const children = getOwnedChildren();
    const pending = [root];
    const visited = new Set(pending);
    const emitted = new Set<string>();
    for (const requester of pending) {
      for (const entry of children.get(requester) ?? []) {
        const agentId = resolveSubagentChildAgentId(entry);
        const child = agentId ? ownerKey(entry.childSessionKey, agentId) : childHistoryKey(entry);
        if (child === root || emitted.has(entry.runId)) {
          continue;
        }
        emitted.add(entry.runId);
        if (predicate(entry)) {
          return true;
        }
        if (agentId && !visited.has(child)) {
          visited.add(child);
          pending.push(child);
        }
      }
    }
    return false;
  }

  function getDescendantEntries(rootSessionKey: string, rootAgentId: string): readonly T[] {
    const root = ownerKey(rootSessionKey, rootAgentId);
    const cached = ownedDescendants.get(root);
    if (cached) {
      return cached;
    }
    const descendants: T[] = [];
    someDescendantEntry(rootSessionKey, rootAgentId, (entry) => {
      descendants.push(entry);
      return false;
    });
    const result = Object.freeze(descendants);
    ownedDescendants.set(root, result);
    return result;
  }
  return {
    inputs,
    get revision() {
      return revision;
    },
    getDescendantKeys,
    getDescendantEntries,
    someDescendantEntry,
    getInMemoryRun: (entry: T) => {
      const key = entry.childSessionKey.trim();
      const rows = memoryRunsByChildSessionKey.get(key);
      if (!rows) {
        return undefined;
      }
      const agentId = resolveSubagentChildAgentId(entry);
      if (agentId) {
        return latestSubagentRun(
          rows,
          (candidate) => resolveSubagentChildAgentId(candidate) === agentId,
        );
      }
      const membership = memberships.get(entry.runId);
      return membership?.memoryChildKey === key && membership.memoryPosition !== undefined
        ? rows[membership.memoryPosition]
        : undefined;
    },
    inMemoryDisplayByChildSessionKey,
    runsByChildSessionKey,
    latestRunsByChildSessionKey,
    runsByControllerSessionKey,
    swarmRunsByRequesterSessionKey,
    patch,
  };
}
