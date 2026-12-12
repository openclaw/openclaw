import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
} from "../agents/subagents/registry/subagent-child-owner-match.js";
import type { SubagentRunReadRecord } from "../agents/subagents/registry/subagent-registry-read.types.js";
import { isSubagentSessionFromEntry } from "../agents/subagents/spawn/subagent-depth-policy.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import type { SessionEntrySelection } from "./session-list-filters.js";
import type { prepareLinkedSessionEntryFilter } from "./session-row-prepared-read.js";
import {
  hasEntry,
  identity as physicalRowIdentity,
  type EntryRow,
} from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type {
  SessionListActiveRunProjector,
  SessionListRowContext,
} from "./session-utils-contracts.js";
import { resolveSessionChildOwners, shouldPropagateChildActivity } from "./session-utils-core.js";

/** Open membership is metadata; running state is read from the current runtime owners. */
export function projectSessionOwnerRunningCounts(
  selection: SessionEntrySelection,
  projection: Pick<SessionRowProjection, "selectEntries" | "readLinkedWorkParents" | "capture">,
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
  const registration = (child: EntryRow) => {
    const run = rowContext.subagentRuns.latestRunsByChildSessionKey.get(child.key);
    return run && matchesSubagentChildSessionOwner(run, child.key, child.agentId) ? run : undefined;
  };
  const links = (child: EntryRow, run?: SubagentRunReadRecord) => {
    const parents = projection.readLinkedWorkParents(child);
    const agentId = run && resolveRecordedRequester(run);
    if (
      !run ||
      (run.requesterAgentId && !agentId) ||
      isIncognitoSessionKey(run.requesterSessionKey)
    ) {
      return { parents, requester: undefined };
    }
    // Plugin completions may return to a conversation distinct from the controller indexed for navigation.
    const requester = parents.find(
      (parent) =>
        parent.key === run.requesterSessionKey &&
        (!agentId || parent.agentId === agentId) &&
        (!run.requesterStorePath || parent.storeTarget.storePath === run.requesterStorePath),
    );
    if (requester || !agentId) {
      return { parents, requester };
    }
    const recorded = projection.capture({
      key: run.requesterSessionKey,
      agentId,
      storePath: run.requesterStorePath,
    });
    return hasEntry(recorded)
      ? { parents: [...parents, recorded], requester: recorded }
      : { parents, requester: undefined };
  };
  const readable = (row: EntryRow) =>
    canReadLinkedEntry?.(row.key, row.entry, row.agentId, row.storeTarget.storePath) !== false;
  const visibleParents = (child: EntryRow, execution: boolean) => {
    const run = registration(child);
    if (
      child.entry.createdIndependently ||
      (!run && !isSubagentSessionFromEntry(child.key, child.entry, child.preparedAcpMeta)) ||
      !readable(child)
    ) {
      return [];
    }
    const { parents, requester } = links(child, run);
    // A registered worker reports to its requester; its controller may only route execution.
    const durable =
      !run &&
      execution &&
      resolveSessionChildOwners({
        key: child.key,
        entry: child.entry,
        now,
        subagentRuns: rowContext.subagentRuns,
        hasActiveRun: true,
      });
    const supervised = parents.filter(
      (parent) =>
        (parent === requester || (durable && durable.includes(parent.key))) &&
        shouldPropagateChildActivity(child.key, child.entry, parent.key),
    );
    if (!supervised.length || !canReadLinkedEntry) {
      return supervised;
    }
    // An unreadable physical competitor excludes this key for its own parents.
    let hiddenParents: Set<EntryRow> | undefined;
    for (const other of projection.selectEntries({ key: child.key, sortBy: null }, true)) {
      if (other !== child && !readable(other)) {
        for (const parent of links(other, registration(other)).parents) {
          (hiddenParents ??= new Set()).add(parent);
        }
      }
    }
    return hiddenParents ? supervised.filter((parent) => !hiddenParents.has(parent)) : supervised;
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
    if (!executing && !registered.has(row.key)) {
      continue;
    }
    const deadline = executing ? Infinity : registered.get(row.key)!;
    const seen = new Set([row]);
    for (const child of seen) {
      for (const parent of visibleParents(child, child !== row || executing)) {
        if (!seen.has(parent)) {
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
