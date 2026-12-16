import {
  isCronRunSessionKey,
  isDreamingNarrativeSessionStoreKey,
} from "./openclaw-runtime-paths.js";
import type { SessionEntry } from "./openclaw-runtime-session.js";
import type { MemorySessionKind } from "./types.js";

type SessionEntrySummary = { sessionKey: string; entry: SessionEntry };

function isDreamingNarrativeSessionKeyLike(value: unknown): boolean {
  return typeof value === "string" && isDreamingNarrativeSessionStoreKey(value);
}

export function classifySessionEntry(
  sessionKey: string,
  entry: SessionEntry,
  cronGeneratedSessionKeys: ReadonlySet<string>,
): {
  generatedByDreamingNarrative: boolean;
  generatedByCronRun: boolean;
  memoryExcluded: boolean;
  sessionKind: MemorySessionKind;
} {
  const generatedByDreamingNarrative =
    isDreamingNarrativeSessionStoreKey(sessionKey) ||
    isDreamingNarrativeSessionKeyLike(entry.spawnedBy);
  const generatedByCronRun = cronGeneratedSessionKeys.has(sessionKey);
  return {
    generatedByDreamingNarrative,
    generatedByCronRun,
    memoryExcluded: entry.privateSession === true,
    sessionKind: generatedByCronRun
      ? "cron"
      : typeof entry.heartbeatIsolatedBaseSessionKey === "string" &&
          entry.heartbeatIsolatedBaseSessionKey.trim()
        ? "heartbeat"
        : generatedByDreamingNarrative || Boolean(entry.spawnedBy)
          ? "subagent"
          : sessionKey.includes(":subagent:")
            ? "subagent"
            : "interactive",
  };
}

function readParentSessionKeys(entry: SessionEntry | undefined): string[] {
  const keys = new Set<string>();
  for (const value of [entry?.parentSessionKey, entry?.spawnedBy]) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) {
      keys.add(trimmed);
    }
  }
  return [...keys];
}

export function collectCronGeneratedSessionKeys(
  summaries: readonly SessionEntrySummary[],
): ReadonlySet<string> {
  const entriesByKey = new Map(summaries.map((summary) => [summary.sessionKey, summary.entry]));
  const cronGeneratedKeys = new Set<string>();
  const visited = new Set<string>();
  const childrenByKey = new Map<string, string[]>();

  const isCronGenerated = (sessionKey: string, entry: SessionEntry | undefined): boolean => {
    if (isCronRunSessionKey(sessionKey)) {
      cronGeneratedKeys.add(sessionKey);
      return true;
    }
    if (visited.has(sessionKey)) {
      return cronGeneratedKeys.has(sessionKey);
    }

    visited.add(sessionKey);
    const generated = readParentSessionKeys(entry).some((parentKey) => {
      const children = childrenByKey.get(parentKey) ?? [];
      children.push(sessionKey);
      childrenByKey.set(parentKey, children);
      return isCronGenerated(parentKey, entriesByKey.get(parentKey));
    });
    if (generated) {
      cronGeneratedKeys.add(sessionKey);
    }
    return generated;
  };

  for (const summary of summaries) {
    isCronGenerated(summary.sessionKey, summary.entry);
  }
  for (const sessionKey of cronGeneratedKeys) {
    for (const child of childrenByKey.get(sessionKey) ?? []) {
      cronGeneratedKeys.add(child);
    }
  }
  return cronGeneratedKeys;
}
