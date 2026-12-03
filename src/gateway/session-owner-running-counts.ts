import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import type { SessionEntrySelection } from "./session-list-filters.js";
import type { prepareLinkedSessionEntryFilter } from "./session-row-prepared-read.js";
import { identity as physicalRowIdentity, type EntryRow } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type {
  SessionListActiveRunProjector,
  SessionListRowContext,
} from "./session-utils-contracts.js";
import { resolveSessionChildOwners, shouldPropagateChildActivity } from "./session-utils-core.js";

/** Open membership is metadata; running state is read from the current runtime owners. */
export function projectSessionOwnerRunningCounts(
  selection: SessionEntrySelection,
  projection: Pick<SessionRowProjection, "selectEntries" | "readLinkedWorkParents">,
  presentation: {
    rowContext: SessionListRowContext;
    executionCandidates?: () => ReadonlySet<string> | undefined;
    active(row: EntryRow): ReturnType<SessionListActiveRunProjector> | undefined;
    canReadLinkedEntry?: ReturnType<typeof prepareLinkedSessionEntryFilter>;
  },
  getTarget: (key: string) => Parameters<typeof physicalRowIdentity>[0] | undefined,
  now: number,
  activeOnly?: boolean,
): SessionEntrySelection {
  const profiles = selection.ownerSessionProfiles;
  if (!selection.ownerSessionCounts || !profiles?.size) {
    return selection;
  }
  const { rowContext, canReadLinkedEntry } = presentation;
  const registered = rowContext.subagentRuns.activeChildRunDeadlines();
  const candidates = presentation.executionCandidates?.();
  if (!registered.size && !candidates?.size) {
    return selection;
  }
  const identities = registered.size
    ? new Set([...registered.keys(), ...(candidates ?? [])])
    : candidates!;
  const rows = projection.selectEntries(
    { candidateSessionIdsOrKeys: identities, sortBy: null },
    true,
  );
  const visibleParents = (child: EntryRow) => {
    const parents = projection.readLinkedWorkParents(child);
    if (!parents.length || !canReadLinkedEntry) {
      return parents;
    }
    const readable = (row: EntryRow) =>
      canReadLinkedEntry(row.key, row.entry, row.agentId, row.storeTarget.storePath);
    if (!readable(child)) {
      return [];
    }
    // A hidden physical competitor excludes this key for its own parent, as in the row view.
    let hiddenParents: Set<EntryRow> | undefined;
    for (const other of projection.selectEntries({ key: child.key, sortBy: null }, true)) {
      if (other !== child && !readable(other)) {
        for (const parent of projection.readLinkedWorkParents(other)) {
          (hiddenParents ??= new Set()).add(parent);
        }
      }
    }
    return hiddenParents ? parents.filter((parent) => !hiddenParents.has(parent)) : parents;
  };
  const counted = new Set<string>();
  const running = new Map<string, number>();
  let expiresAt = selection.activityExpiresAt ?? Infinity;
  const include = (row: EntryRow, deadline: number) => {
    const key =
      activeOnly && (row.key === "global" || row.key === "unknown")
        ? JSON.stringify([row.key, row.agentId])
        : row.key;
    const profile = profiles.get(key);
    if (!profile) {
      return;
    }
    const selected = getTarget(key);
    if (!selected || physicalRowIdentity(selected) !== physicalRowIdentity(row)) {
      return;
    }
    expiresAt = Math.min(expiresAt, deadline);
    if (!counted.has(key)) {
      counted.add(key);
      running.set(profile, (running.get(profile) ?? 0) + 1);
    }
  };
  for (const row of rows) {
    const direct =
      candidates?.has(row.key) || candidates?.has(row.entry.sessionId)
        ? presentation.active(row)
        : undefined;
    if (direct?.active && direct.status === "queued") {
      continue;
    }
    const executing = direct?.active === true;
    if (executing) {
      include(row, Infinity);
    }
    const spawnedExecution =
      executing &&
      (isSubagentSessionKey(row.key) ||
        Boolean(row.entry.spawnedBy) ||
        rowContext.subagentRuns.latestRunsByChildSessionKey.has(row.key));
    if (!row.parents.size || (!spawnedExecution && !registered.has(row.key))) {
      continue;
    }
    const deadline = spawnedExecution ? Infinity : registered.get(row.key)!;
    const seen = new Set([row]);
    for (const child of seen) {
      for (const parent of visibleParents(child)) {
        if (
          seen.has(parent) ||
          (child === row &&
            !spawnedExecution &&
            rowContext.subagentRuns.latestRunsByChildSessionKey.get(row.key)
              ?.requesterSessionKey !== parent.key)
        ) {
          continue;
        }
        if (
          shouldPropagateChildActivity(child.key, child.entry, parent.key) &&
          resolveSessionChildOwners({
            key: child.key,
            entry: child.entry,
            now,
            subagentRuns: rowContext.subagentRuns,
            hasActiveRun: true,
          }).includes(parent.key)
        ) {
          include(parent, deadline);
          seen.add(parent);
        }
      }
    }
  }
  return {
    ...selection,
    ownerSessionCounts: selection.ownerSessionCounts.map((count) => ({
      ...count,
      running: running.get(count.profileId) ?? 0,
    })),
    ...(Number.isFinite(expiresAt) ? { activityExpiresAt: expiresAt } : {}),
  };
}
