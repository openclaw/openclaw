import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";

type ComparableSubagentRun = {
  runId: string;
  createdAt: number;
  generation?: number;
};

type GenerationalSubagentRun = ComparableSubagentRun & {
  childSessionKey?: string;
  childAgentId?: string;
};

export type SubagentRunIdentity = GenerationalSubagentRun & {
  collect?: boolean;
  swarmRunId?: string;
  schedulerSlotId?: string;
  taskRunId?: string;
  requesterSessionKey?: string;
  requesterAgentId?: string;
  requesterStorePath?: string;
};

export function getSubagentRunIdentity(entry: SubagentRunIdentity): string {
  return JSON.stringify([
    entry.runId,
    entry.taskRunId ?? entry.runId,
    normalizeGeneration(entry),
    entry.createdAt,
    entry.childSessionKey,
    entry.childAgentId,
    entry.requesterSessionKey,
    entry.requesterAgentId,
    entry.requesterStorePath,
  ]);
}

export function isSameSubagentTask(
  current: Pick<SubagentRunIdentity, "runId" | "taskRunId">,
  expected: Pick<SubagentRunIdentity, "runId" | "taskRunId">,
): boolean {
  return (current.taskRunId ?? current.runId) === (expected.taskRunId ?? expected.runId);
}

export function isSameSubagentRun(
  current: SubagentRunIdentity | undefined | null,
  expected: SubagentRunIdentity | undefined | null,
): boolean {
  return Boolean(
    current &&
    expected &&
    current.runId === expected.runId &&
    isSameSubagentTask(current, expected) &&
    normalizeGeneration(current) === normalizeGeneration(expected) &&
    asFiniteNumber(current.createdAt) === asFiniteNumber(expected.createdAt) &&
    current.childSessionKey === expected.childSessionKey &&
    current.childAgentId === expected.childAgentId &&
    current.requesterSessionKey === expected.requesterSessionKey &&
    current.requesterAgentId === expected.requesterAgentId &&
    current.requesterStorePath === expected.requesterStorePath,
  );
}

const runtimeKeys = new WeakMap<object, object>();

export function getSubagentRunRuntimeKey(entry: object): object {
  let key = runtimeKeys.get(entry);
  if (!key) {
    key = {};
    runtimeKeys.set(entry, key);
  }
  return key;
}

export function bindSubagentRunRuntimeKey(entry: object, key: object): void {
  runtimeKeys.set(entry, key);
}

export function retainSubagentRunRuntimeOwner(
  current: SubagentRunIdentity | undefined,
  next: SubagentRunIdentity,
): void {
  if (!runtimeKeys.has(next)) {
    bindSubagentRunRuntimeKey(
      next,
      current && isSameSubagentRun(current, next) ? getSubagentRunRuntimeKey(current) : {},
    );
  }
}

export function isQueuedSubagentRunRekey(
  previous: SubagentRunIdentity,
  next: SubagentRunIdentity,
): boolean {
  const alias = previous.swarmRunId ?? previous.runId;
  return (
    previous.runId !== next.runId &&
    previous.collect === true &&
    next.collect === true &&
    next.swarmRunId === alias &&
    (previous.schedulerSlotId ?? alias) === (next.schedulerSlotId ?? next.swarmRunId) &&
    (previous.taskRunId ?? alias) === (next.taskRunId ?? next.swarmRunId) &&
    normalizeGeneration(previous) === normalizeGeneration(next) &&
    previous.createdAt === next.createdAt &&
    previous.childSessionKey === next.childSessionKey &&
    previous.childAgentId === next.childAgentId &&
    previous.requesterSessionKey === next.requesterSessionKey &&
    previous.requesterAgentId === next.requesterAgentId &&
    previous.requesterStorePath === next.requesterStorePath
  );
}

export function isSameSubagentRunOwner(
  current: SubagentRunIdentity | undefined | null,
  expected: SubagentRunIdentity | undefined | null,
): boolean {
  if (!current || !expected) {
    return false;
  }
  if (current === expected) {
    return true;
  }
  const key = runtimeKeys.get(current);
  return (
    key !== undefined &&
    key === runtimeKeys.get(expected) &&
    (isSameSubagentRun(current, expected) ||
      isQueuedSubagentRunRekey(expected, current) ||
      isQueuedSubagentRunRekey(current, expected))
  );
}

// Only use within one synchronous pass. A queued run can change IDs without
// changing owners. Keep the first match and verify its full identity as usual.
export function createSubagentRunOwnerLookup<T extends SubagentRunIdentity>(
  current: readonly T[],
  lookups: number,
): (observed: T) => T | undefined {
  const scan = (observed: T) => {
    for (const candidate of current) {
      if (isSameSubagentRunOwner(candidate, observed)) {
        return candidate;
      }
    }
    return undefined;
  };
  if (lookups <= 1 || current.length <= 1) {
    return scan;
  }
  const first = new Map<object, T>();
  for (const candidate of current) {
    const key = runtimeKeys.get(candidate) ?? candidate;
    if (!first.has(key)) {
      first.set(key, candidate);
    }
  }
  return (observed) => {
    const candidate = first.get(runtimeKeys.get(observed) ?? observed);
    if (!candidate || isSameSubagentRunOwner(candidate, observed)) {
      return candidate;
    }
    // Copies sharing the key may belong to different generations.
    return scan(observed);
  };
}

export function currentSubagentRunOrObserved<T extends SubagentRunIdentity>(
  runs: ReadonlyMap<string, T>,
  observed: T,
): T {
  const current = runs.get(observed.runId);
  return current && isSameSubagentRunOwner(current, observed) ? current : observed;
}

export function copySubagentRunRuntimeOwner<T extends object>(source: object, copy: T): T {
  bindSubagentRunRuntimeKey(copy, getSubagentRunRuntimeKey(source));
  return copy;
}

function normalizeGeneration(entry: ComparableSubagentRun): number {
  return asFiniteNumber(entry.generation) ?? 0;
}

export function compareSubagentRunGeneration(
  left: ComparableSubagentRun,
  right: ComparableSubagentRun,
): number {
  const generationDelta = normalizeGeneration(left) - normalizeGeneration(right);
  if (generationDelta !== 0) {
    return generationDelta;
  }
  const createdAtDelta = left.createdAt - right.createdAt;
  if (createdAtDelta !== 0) {
    return createdAtDelta;
  }
  return left.runId.localeCompare(right.runId);
}

export function recordLatestSubagentRun<T extends ComparableSubagentRun>(
  map: Map<string, T>,
  key: string,
  entry: T,
): void {
  const existing = map.get(key);
  if (!existing || compareSubagentRunGeneration(entry, existing) > 0) {
    map.set(key, entry);
  }
}

export function latestSubagentRun<T extends ComparableSubagentRun>(
  runs: Iterable<T>,
  matches?: (entry: T) => boolean,
): T | undefined {
  let latest: T | undefined;
  for (const entry of runs) {
    if (
      (!matches || matches(entry)) &&
      (!latest || compareSubagentRunGeneration(entry, latest) > 0)
    ) {
      latest = entry;
    }
  }
  return latest;
}

export function isSubagentRunGenerationCandidate(
  entry: Pick<GenerationalSubagentRun, "childSessionKey" | "childAgentId">,
  childSessionKey: string,
  childAgentId?: string,
): boolean {
  return (
    entry.childSessionKey === childSessionKey &&
    (!resolveSubagentChildAgentId(entry) ||
      matchesSubagentChildSessionOwner(entry, childSessionKey, childAgentId))
  );
}

export function nextSubagentRunGeneration(
  runs: Iterable<GenerationalSubagentRun>,
  childSessionKey: string,
  childAgentId?: string,
): number {
  let generation = 0;
  for (const entry of runs) {
    if (isSubagentRunGenerationCandidate(entry, childSessionKey, childAgentId)) {
      generation = Math.max(generation, normalizeGeneration(entry));
    }
  }
  return generation + 1;
}
