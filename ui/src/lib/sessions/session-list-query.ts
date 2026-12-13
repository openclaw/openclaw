import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY } from "../../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { SESSION_LIST_EXCLUDE_SUBAGENT_KEYS } from "../../../../packages/gateway-protocol/src/server-capabilities.ts";
import { isConversationConfigChange } from "../../../../src/config/read-dependencies.js";
import type { createDeferredCore } from "../../../../src/shared/deferred.js";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import { SESSIONS_LIST_OWNER_LIMIT } from "../../../../src/shared/session-list-limits.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { isGatewayCapabilityAdvertised } from "../gateway-methods.ts";
import type { createSessionEventRefreshCoordinator } from "./event-refresh-coordinator.ts";
import { compareSessionRowsByUpdatedAt, sessionMatchesArchivedFilter } from "./navigation.ts";
import {
  normalizeAgentId,
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "./session-key.ts";
import {
  buildSessionListParams,
  DEFAULT_SESSION_LIST_QUERY,
  normalizeManagedSessionListQuery,
  type SessionWindowExpiry,
} from "./session-requests.ts";
import {
  hasSessionChangedAncestorCoverage,
  createExistingSessionMatcher,
  parseSessionChangedEvent,
  reconcileParsedSessionChangedRow,
  sessionChangedSnapshots,
} from "./session-row-reconcile.ts";
import type {
  SessionGateway,
  SessionConnectionScope,
  SessionListOptions,
  SessionListScope,
  SessionListSnapshot,
  SessionRefreshOptions,
  SessionRefreshOutcome,
} from "./session-types.ts";

type SessionListRowLookup = (key: string, agentId?: string | null) => GatewaySessionRow | undefined;

function changesOwnerExecution(reason: string | null | undefined, phase: unknown): boolean {
  return (
    phase === "start" ||
    phase === "end" ||
    phase === "error" ||
    reason === "run-capacity" ||
    reason === "subagent-status" ||
    reason === "agent.run.started" ||
    reason === "agent.input.settled"
  );
}

/** Config and profile-targeted pin writes can move a window boundary without a row event. */
export function isSessionListInvalidation(event: GatewayEventFrame): boolean {
  if (event.event !== "users.prefs.changed") {
    return isConversationConfigChange(event);
  }
  // The Gateway targets the authenticated connection, including aliases of the canonical profile.
  const keys = asOptionalRecord(event.payload)?.keys;
  return Array.isArray(keys) && keys.includes(UI_RAIL_SHORTCUTS_PREFERENCE_KEY);
}

/** Held members and certified query exclusions can replace a list read. */
export function canApplySessionListSnapshot(
  result: SessionsListResult | null,
  payload: unknown,
  options: SessionListOptions,
  sortBy: "updatedAt" | "activity" = "updatedAt",
  observedRow?: SessionListRowLookup,
  viewerProfileId?: string,
): boolean {
  const parsed = parseSessionChangedEvent(payload);
  const countsOnly = options.includeOwnerSessionCounts === true;
  if (
    !result ||
    !parsed ||
    options.archivedFilter === "snoozed" ||
    !isPrimarySessionListQuery({
      ...options,
      archivedFilter: "active",
      excludeSubagents: false,
      excludeSubagentKeys: false,
      includeDerivedTitles: true,
      includeLastMessage: true,
      includeGlobal: true,
      includeUnknown: true,
      hasBoard: undefined,
      boardFace: undefined,
      spawnedBy: undefined,
      subagentView: undefined,
      includeOwnerSessionCounts: false,
      involvingMe: false,
      ownerId: undefined,
      excludeCron: countsOnly ? false : options.excludeCron,
      excludeSystem: countsOnly ? false : options.excludeSystem,
    })
  ) {
    return false;
  }
  const [change, event] = parsed;
  if (
    !asOptionalRecord(event.session) ||
    event.catalogChanged === true ||
    event.phase === "reset" ||
    (options.offset ?? 0) > 0
  ) {
    return false;
  }
  const snapshots = sessionChangedSnapshots(payload);
  const complete = Array.isArray(event.ancestorSessions);
  const ownerExecutionChanged = countsOnly && changesOwnerExecution(change.reason, event.phase);
  let covered = false;
  for (const snapshot of snapshots) {
    const parsedSnapshot = parseSessionChangedEvent(snapshot);
    if (!parsedSnapshot) {
      return false;
    }
    const [info, , source] = parsedSnapshot;
    const agentId = info.agentId ?? parseAgentSessionKey(info.key)?.agentId;
    if (
      options.agentId &&
      agentId &&
      normalizeAgentId(options.agentId) !== normalizeAgentId(agentId)
    ) {
      continue;
    }
    // A worker or a readable ancestor is in scope. Another descriptor can already
    // hold the new execution state while the count still reflects the old one.
    if (ownerExecutionChanged) {
      return false;
    }
    // The owner-count adapter consumes the aggregate, not the single sampled row.
    let existing =
      result.sessions.find(
        createExistingSessionMatcher(info.key, info.agentId ?? options.agentId ?? null),
      ) ?? (countsOnly ? observedRow?.(info.key, info.agentId) : undefined);
    const parent = options.spawnedBy;
    if (parent && areUiSessionKeysEquivalent(info.key, parent)) {
      // A parent cannot belong to its own child query. Its own event must still
      // certify unchanged children; ancestor copies accompany the child's facts.
      if (snapshot === payload) {
        const children = source.childSessions;
        if (
          options.subagentView ||
          !complete ||
          result.hasMore !== false ||
          !Array.isArray(source.childOwnerSessionKeys) ||
          (children !== undefined && !Array.isArray(children)) ||
          (source.isMain === true && children === undefined) ||
          (children ?? []).length !== result.sessions.length ||
          !result.sessions.every((row) =>
            (children ?? []).some(
              (key) => typeof key === "string" && areUiSessionKeysEquivalent(row.key, key),
            ),
          )
        ) {
          return false;
        }
      }
      covered = true;
      continue;
    }
    const subagentExcluded =
      (options.excludeSubagents === true || options.excludeSubagentKeys === true) &&
      isSubagentSessionKey(info.key);
    const parentKeys = [
      existing?.spawnedBy ?? source.spawnedBy,
      existing?.controlOwnerSessionKey ?? source.controlOwnerSessionKey,
      existing?.parentSessionKey ?? source.parentSessionKey,
    ].filter((key): key is string => typeof key === "string" && Boolean(key));
    // Missing certification means the bounded Gateway traversal was incomplete.
    if (
      (!complete &&
        (isSubagentSessionKey(info.key) ||
          parentKeys.length > 0 ||
          existing?.childSessions?.length)) ||
      !hasSessionChangedAncestorCoverage(
        result.sessions,
        info.key,
        parentKeys,
        complete ? snapshots : undefined,
      )
    ) {
      return false;
    }
    if (subagentExcluded && !countsOnly) {
      covered = true;
      continue;
    }
    // Owner totals cover the full roster, not just this sampled page.
    // Without the prior row, exclusion cannot prove its contribution is unchanged.
    if (countsOnly && !existing) {
      return false;
    }
    const previous = !existing && complete ? observedRow?.(info.key, info.agentId) : undefined;
    const excluded =
      !existing &&
      complete &&
      reconcileParsedSessionChangedRow(previous, parsedSnapshot, {
        resultAgentId: options.agentId,
        archivedFilter: "all",
        admitSnapshot: true,
      }).admittedRow;
    if (
      excluded &&
      ((parent &&
        excluded.childOwnerSessionKeys !== undefined &&
        !excluded.childOwnerSessionKeys.includes(parent)) ||
        (options.hasBoard !== undefined &&
          excluded.hasBoard !== undefined &&
          excluded.hasBoard !== options.hasBoard) ||
        (options.boardFace !== undefined && excluded.boardFace !== options.boardFace) ||
        (options.includeGlobal === false && excluded.kind === "global") ||
        (options.excludeDock !== false && excluded.isDock === true) ||
        (options.includeUnknown === false && excluded.kind === "unknown") ||
        !sessionMatchesArchivedFilter(excluded, options.archivedFilter ?? "active") ||
        (options.involvingMe === true && excluded.hiddenFromInvolvingMe === true))
    ) {
      // An off-page child can leave a filtered view without changing any
      // loaded row. A new exclusion alone cannot preserve its total or cursor.
      if (
        parent &&
        options.subagentView &&
        (result.hasMore === true || (result.totalCount ?? 0) > result.sessions.length) &&
        !(
          previous &&
          previous.sessionId === excluded.sessionId &&
          ((previous.childOwnerSessionKeys !== undefined &&
            !previous.childOwnerSessionKeys.includes(parent)) ||
            !sessionMatchesArchivedFilter(previous, options.archivedFilter ?? "active"))
        )
      ) {
        return false;
      }
      covered = true;
      continue;
    }
    // A certified different parent cannot affect either child view. For this
    // parent, only the Gateway can admit membership across a lifecycle change.
    if (options.subagentView) {
      return false;
    }
    const windowSize =
      result.nextOffset ?? result.limitApplied ?? options.limit ?? DEFAULT_SESSION_LIST_QUERY.limit;
    if (excluded && result.hasMore === true && sortBy === "updatedAt") {
      const newerRows = result.sessions.filter(
        (row) =>
          sessionMatchesArchivedFilter(row, options.archivedFilter ?? "active") &&
          compareSessionRowsByUpdatedAt(row, excluded) < 0,
      );
      if (
        newerRows.length >= windowSize &&
        (options.ownerFirst !== true ||
          (viewerProfileId &&
            (!(
              excluded.owner?.actor.identity?.type === "profile" &&
              excluded.owner.actor.identity.id === viewerProfileId
            ) ||
              // Owned ancestors below both bounded windows cannot enter either page.
              newerRows.filter(
                (row) =>
                  row.owner?.actor.identity?.type === "profile" &&
                  row.owner.actor.identity.id === viewerProfileId,
              ).length >= Math.min(windowSize, SESSIONS_LIST_OWNER_LIMIT))))
      ) {
        covered = true;
        continue;
      }
    }
    // A known nonowner can prove unchanged exclusion, but still needs every
    // ownership/lineage check below: owner changes also invalidate picker facets.
    if (!existing && options.ownerId && complete) {
      const observed = observedRow?.(info.key, info.agentId);
      if (observed?.owner?.actor.id && observed.owner.actor.id !== options.ownerId.trim()) {
        existing = observed;
      }
    }
    const next = reconcileParsedSessionChangedRow(existing, parsedSnapshot, {
      resultAgentId: options.agentId,
      archivedFilter: "all",
    }).admittedRow;
    if (
      !existing ||
      !next ||
      !sessionMatchesArchivedFilter(existing, options.archivedFilter ?? "active") ||
      existing.sessionId !== next.sessionId ||
      existing.kind !== next.kind ||
      (options.excludeDock !== false && (existing.isDock === true || next.isDock === true)) ||
      (existing.archived === true) !== (next.archived === true) ||
      (existing.pinned === true) !== (next.pinned === true) ||
      existing.pinnedAt !== next.pinnedAt ||
      // A row event cannot replace the Gateway wake deadline for the whole list.
      existing.snoozedUntil !== next.snoozedUntil ||
      JSON.stringify(existing.owner) !== JSON.stringify(next.owner) ||
      JSON.stringify(existing.createdActor) !== JSON.stringify(next.createdActor) ||
      existing.spawnedBy !== next.spawnedBy ||
      existing.controlOwnerSessionKey !== next.controlOwnerSessionKey ||
      existing.parentSessionKey !== next.parentSessionKey ||
      existing.sidebarRoot !== next.sidebarRoot ||
      (options.involvingMe === true &&
        (!viewerProfileId ||
          next.hiddenFromInvolvingMe !== false ||
          (!info.isAncestorReference && source.hiddenFromInvolvingMe !== false) ||
          !(
            (next.owner?.actor.identity?.type === "profile" &&
              next.owner.actor.identity.id === viewerProfileId) ||
            next.participants?.some(
              ({ identity }) => identity.type === "profile" && identity.id === viewerProfileId,
            )
          ))) ||
      (countsOnly &&
        (existing.hasActiveRun !== next.hasActiveRun ||
          existing.hasActiveSubagentRun !== next.hasActiveSubagentRun ||
          existing.status !== next.status ||
          existing.subagentRunState !== next.subagentRunState ||
          existing.visibility !== next.visibility ||
          existing.sharingRole !== next.sharingRole ||
          existing.category !== next.category ||
          existing.classification !== next.classification ||
          // Stored labels prove stable system filtering; presented fallback names cannot.
          (!(existing.label?.trim() && next.label?.trim()) &&
            !(
              (existing.createdActor?.type === "human" ||
                existing.createdActor?.type === "system") &&
              existing.classification !== "heartbeat"
            )))) ||
      (parent &&
        (!existing.childOwnerSessionKeys?.includes(parent) ||
          !next.childOwnerSessionKeys?.includes(parent))) ||
      (options.hasBoard !== undefined &&
        (existing.hasBoard !== options.hasBoard || next.hasBoard !== options.hasBoard)) ||
      (options.boardFace !== undefined &&
        (existing.boardFace !== options.boardFace || next.boardFace !== options.boardFace))
    ) {
      return false;
    }
    // A member whose rank only improves cannot evict another member. Missing rows,
    // pin/archive/owner changes and backwards clocks need authoritative admission.
    if (
      !info.isAncestorReference &&
      (info.updatedAt === null ||
        info.updatedAt < (existing.updatedAt ?? 0) ||
        (info.snapshotAt !== undefined && info.snapshotAt < (existing.snapshotAt ?? 0)) ||
        (sortBy === "activity" &&
          sessionActivityTimestamp(next) < sessionActivityTimestamp(existing)))
    ) {
      return false;
    }
    // Only a retained row crossing into the shared page can displace its boundary.
    if (
      !info.isAncestorReference &&
      crossesSharedSessionWindow(result, existing, next, windowSize)
    ) {
      return false;
    }
    covered = true;
  }
  return covered;
}

function crossesSharedSessionWindow(
  result: SessionsListResult,
  existing: GatewaySessionRow,
  next: GatewaySessionRow,
  windowSize: number,
): boolean {
  return (
    next.updatedAt !== existing.updatedAt &&
    result.hasMore !== false &&
    result.sessions.length > windowSize &&
    result.sessions.filter((row) => compareSessionRowsByUpdatedAt(row, existing) <= 0).length >
      windowSize &&
    result.sessions.filter((row) => compareSessionRowsByUpdatedAt(row, next) <= 0).length <
      windowSize
  );
}

export function isForegroundReplacement(options: SessionRefreshOptions): boolean {
  return options.append !== true && options.backgroundHydrate !== true;
}

export function sessionListAgentMatcher(agentId?: string | null) {
  const normalized = agentId ? normalizeAgentId(agentId) : null;
  return (queryAgentId?: string | null) =>
    !normalized || !queryAgentId?.trim() || normalizeAgentId(queryAgentId) === normalized;
}

/** Capture membership before event reconciliation can remove or move a known child. */
export function sessionListEventMatcher(payload: unknown) {
  const matches = sessionChangedSnapshots(payload).map(sessionListSnapshotMatcher);
  return (scope: SessionListScope, result?: SessionsListResult | null): boolean =>
    matches.some((match) => match(scope, result));
}

function sessionListSnapshotMatcher(payload: unknown) {
  const parsed = parseSessionChangedEvent(payload);
  const info = parsed?.[0];
  const event = parsed?.[1] ?? asOptionalRecord(payload);
  const source = parsed?.[2];
  const matchesAgent = sessionListAgentMatcher(
    info?.agentId ??
      parseAgentSessionKey(info?.key)?.agentId ??
      (typeof event?.agentId === "string" ? event.agentId : undefined),
  );
  const owners = [
    source?.controlOwnerSessionKey,
    source?.spawnedBy,
    source?.parentSessionKey,
    event?.parentSessionKey,
  ];
  // A patch reports the current sidebar placement, without listing the fields that changed.
  // Persistent workers can leave or rejoin their requester's running total when promoted or nested.
  const possibleWorkerPlacement =
    info?.reason === "patch" &&
    !isSubagentSessionKey(info.key) &&
    typeof source?.sidebarRoot === "boolean" &&
    (source.sidebarRoot || owners.some((owner) => typeof owner === "string" && owner.length > 0));
  const countWithoutAncestry =
    !Array.isArray(event?.ancestorSessions) &&
    (possibleWorkerPlacement || changesOwnerExecution(info?.reason, event?.phase));
  return (scope: SessionListScope, result?: SessionsListResult | null): boolean => {
    const parent = scope.spawnedBy;
    if (parent && info && areUiSessionKeysEquivalent(info.key, parent)) {
      return true;
    }
    if (!matchesAgent(scope.agentId)) {
      // A worker may contribute to a different agent's owner count through an unreported ancestor.
      return scope.includeOwnerSessionCounts === true && countWithoutAncestry;
    }
    if (!parent || !info) {
      return true;
    }
    if (
      result?.sessions.some((row) => areUiSessionKeysEquivalent(row.key, info.key)) ||
      owners.some((owner) => typeof owner === "string" && areUiSessionKeysEquivalent(owner, parent))
    ) {
      return true;
    }
    // An incomplete window cannot rule out a former child beyond its loaded page,
    // even when a move event names its new parent explicitly.
    return (
      !result ||
      result.hasMore === true ||
      (result.totalCount ?? result.sessions.length) > result.sessions.length
    );
  };
}

export type SessionRefreshAttempt = {
  options: SessionRefreshOptions;
  matchesRequestedQuery: boolean;
  result: SessionsListResult | null;
  outcome: SessionRefreshOutcome;
};

/** Return only outcomes whose accepted request reconciled this mutation's scope. */
export function sessionMutationRefreshOutcome(
  attempt: SessionRefreshAttempt | null,
  agentId: string | null | undefined,
): SessionRefreshOutcome | null {
  if (!attempt) {
    return null;
  }
  if (attempt.outcome.status === "failed" || !agentId?.trim()) {
    return attempt.matchesRequestedQuery ? attempt.outcome : null;
  }
  const result = attempt.result;
  const complete =
    result &&
    !result.hasMore &&
    (result.totalCount ?? result.sessions.length) <= result.sessions.length;
  return !attempt.options.append &&
    sessionListAgentMatcher(agentId)(attempt.options.agentId) &&
    (attempt.options.agentId?.trim() || complete)
    ? attempt.outcome
    : null;
}

export type QueuedSessionRefresh = {
  options: SessionRefreshOptions;
  intent: "explicit" | "automatic" | "reconcile" | (() => string | null);
  foreground?: boolean;
  bootstrap?: boolean;
  errorOwner: { options: SessionRefreshOptions; isCurrent?: () => boolean };
  completions: Array<{
    options: SessionRefreshOptions;
    reconcile: boolean;
    complete: (refresh: Promise<SessionRefreshAttempt | null> | null) => void;
  }>;
};

export function coalesceSessionRefresh(
  current: QueuedSessionRefresh | null,
  next: QueuedSessionRefresh,
  snapshot: SessionGateway["snapshot"],
): QueuedSessionRefresh {
  if (!current) {
    return next;
  }
  // Explicit intent remains authoritative over automatic hydration and weaker queries.
  if (
    (next.intent !== "automatic" || current.intent === "automatic") &&
    (next.intent !== "reconcile" ||
      current.intent === "automatic" ||
      current.intent === "reconcile") &&
    (isForegroundReplacement(next.options) || !isForegroundReplacement(current.options))
  ) {
    current.options = next.options;
    current.intent = next.intent;
    current.foreground = next.foreground;
    current.bootstrap = next.bootstrap;
    current.errorOwner = next.errorOwner;
  } else if (
    next.intent === "reconcile" &&
    isSameSessionListQuery(
      prepareSessionRefreshOptions(current.options, snapshot),
      prepareSessionRefreshOptions(next.options, snapshot),
      false,
    )
  ) {
    // Reconciliation may own a matching query's error without replacing selection.
    current.errorOwner = next.errorOwner;
  }
  current.completions.push(...next.completions);
  return current;
}

export type ManagedSessionListRefresh = {
  append: boolean;
  offset?: number;
  invalidated?: true;
  background?: true;
};

export type PrimarySessionListPresentation = {
  isCurrent: () => boolean;
  finishWindowRead: (error?: unknown) => void;
  accept: (
    result: SessionsListResult | null,
    failure?: { error: unknown },
  ) => SessionRefreshAttempt | null;
};
export type PrimarySessionListRead = {
  options: SessionRefreshOptions;
  completion: ReturnType<typeof createDeferredCore<SessionRefreshAttempt | null>>;
  queued: QueuedSessionRefresh | null;
  snapshot: SessionGateway["snapshot"];
  presentation?: PrimarySessionListPresentation;
};
type ManagedRead = {
  refresh: ManagedSessionListRefresh;
  finishWindowRead: (error?: unknown) => void;
  completion: ReturnType<typeof createDeferredCore<void>>;
};
/** One admitted transport attempt, independent of either consumer's publication lifetime. */
export type SessionListRead = {
  entry: ManagedSessionList;
  issuedAt: number;
  expiry?: SessionWindowExpiry;
  params: Readonly<ReturnType<typeof buildSessionListParams> & { pageSize?: number }>;
  scope: SessionConnectionScope;
  revision: number;
  generation: number;
  managed?: ManagedRead;
  primary: Set<PrimarySessionListRead>;
};

export type ObservedSessionList = {
  scope: SessionListScope;
  connectionEpoch: number | null;
  snapshot: SessionListSnapshot;
  listeners: Set<(snapshot: SessionListSnapshot) => void>;
};

export type ManagedSessionList = ObservedSessionList & {
  /** Managed refreshes retain their snapshot until a subscriber or warm lease retires it. */
  retainSnapshot: boolean;
  /** A live primary window may be reused for selection until its next invalidation. */
  warmPrimary?: boolean;
  key: string;
  query: ReturnType<typeof normalizeManagedSessionListQuery>;
  retainedLimit: number;
  /** Raw page identities, scoped to this window, for completeness despite hidden rows. */
  receivedKeys: Set<string>;
  startupRetryAttempt: number;
  deniedConnectionEpoch: number | null;
  /** Invalidation retires remaining pages without cancelling the correlated RPC. */
  readGeneration: number;
  readRevision: number;
  coordinator: ReturnType<typeof createSessionEventRefreshCoordinator>;
  pending: Promise<void> | null;
  failedReplacement?: boolean;
  /** Admitted reads may serve primary presentation and observed membership independently. */
  reads: Set<SessionListRead>;
  queued: ManagedSessionListRefresh | null;
};

export function sessionListsNeedingEventRefresh(
  lists: Iterable<ManagedSessionList>,
  payload: unknown,
  matches: ReturnType<typeof sessionListEventMatcher>,
  observedRow: SessionListRowLookup,
  connectionEpoch: number | null,
  viewerProfileId?: string,
): Set<ManagedSessionList> {
  const invalidated = new Set<ManagedSessionList>();
  for (const entry of lists) {
    if (
      matches(entry.query, entry.snapshot.result) &&
      (entry.connectionEpoch !== connectionEpoch ||
        entry.snapshot.error !== null ||
        !canApplySessionListSnapshot(
          entry.snapshot.result,
          payload,
          entry.scope,
          "updatedAt",
          observedRow,
          viewerProfileId,
        ))
    ) {
      invalidated.add(entry);
    }
  }
  return invalidated;
}

/** Recheck overlapping row facts against the membership accepted by the read. */
export function sessionListReadNeedsEventRefresh(
  previous: SessionsListResult | null,
  response: SessionsListResult | null,
  result: SessionsListResult | null,
  issuedRevision: number,
  options: SessionListOptions,
  rowRevision: (row: GatewaySessionRow) => number,
): boolean {
  const windowSize =
    response?.nextOffset ??
    response?.limitApplied ??
    options.limit ??
    DEFAULT_SESSION_LIST_QUERY.limit;
  return (
    previous?.sessions.some((row) => {
      if (rowRevision(row) <= issuedRevision) {
        return false;
      }
      const matchesKey = createExistingSessionMatcher(
        row.key,
        options.agentId ?? row.agentId ?? null,
      );
      const matches = (candidate: GatewaySessionRow) =>
        candidate.sessionId === row.sessionId && matchesKey(candidate);
      const accepted = response?.sessions.find(matches);
      const latest = result?.sessions.find(matches);
      return (
        !response ||
        !accepted ||
        !latest ||
        crossesSharedSessionWindow(response, accepted, latest, windowSize)
      );
    }) ?? false
  );
}

export function supportsWorkerKeyFilter(snapshot: SessionGateway["snapshot"]): boolean {
  return isGatewayCapabilityAdvertised(snapshot, SESSION_LIST_EXCLUDE_SUBAGENT_KEYS) === true;
}

export function isPrimarySessionListQuery(options: SessionListScope): boolean {
  if (
    options.backgroundOnly ||
    options.includeDerivedTitles === false ||
    options.includeLastMessage === false
  ) {
    return false;
  }
  const query = normalizeManagedSessionListQuery(options);
  return (
    query.archived === undefined &&
    !query.snoozedOnly &&
    !query.spawnedBy &&
    !query.subagentView &&
    (query.boardFace ?? query.hasBoard) === undefined &&
    !query.activeMinutes &&
    !query.search &&
    !query.ownerId &&
    query.group === undefined &&
    query.involvingMe !== true &&
    query.includeOwnerSessionCounts !== true &&
    query.excludeSubagents !== true &&
    query.excludeSubagentKeys !== true &&
    query.excludeCron !== true &&
    query.excludeSystem !== true &&
    query.excludeDock !== false &&
    query.includeGlobal === true &&
    query.includeUnknown === true &&
    query.configuredAgentsOnly === true
  );
}

export function isSameSessionListQuery(
  previous: SessionListScope,
  next: SessionListScope,
  append: boolean,
): boolean {
  const { source: _previousSource, ...previousQuery } = buildSessionListParams(previous);
  const { source: _nextSource, ...nextQuery } = buildSessionListParams(next);
  // Appending changes the page window without replacing its query owner.
  if (append) {
    previousQuery.limit = nextQuery.limit;
    previousQuery.ownerFirst = nextQuery.ownerFirst;
  }
  return JSON.stringify(previousQuery) === JSON.stringify(nextQuery);
}

export function prepareSessionRefreshOptions(
  options: SessionRefreshOptions,
  snapshot: SessionGateway["snapshot"],
): SessionRefreshOptions {
  // Every canonical roster replaces visible names, so omitted title enrichment
  // must inherit the UI default in both the request and its query identity.
  const prepared = {
    ...options,
    rowMode: options.rowMode ?? "sidebar",
    source: options.source ?? "sidebar",
    excludeDock: options.excludeDock ?? true,
    includeDerivedTitles: options.includeDerivedTitles ?? true,
  } satisfies SessionRefreshOptions;
  if (
    !snapshot.selfUser?.id.trim() ||
    prepared.append === true ||
    !isPrimarySessionListQuery(prepared)
  ) {
    return prepared;
  }
  return { ...prepared, ownerFirst: true };
}

export function queuedSessionRefreshCompletion(
  queued: QueuedSessionRefresh | null,
  options: SessionRefreshOptions,
): Promise<SessionRefreshAttempt | null> | null {
  return queued
    ? new Promise((resolve) => {
        queued.completions.push({ options, reconcile: false, complete: resolve });
      })
    : null;
}

export function completeSessionRefreshWaiters(
  queued: QueuedSessionRefresh,
  next: Promise<SessionRefreshAttempt | null>,
  reconciled: Promise<SessionRefreshAttempt | null>,
  snapshot: SessionGateway["snapshot"],
): void {
  queued.completions.forEach(({ options, reconcile, complete }) => {
    const requested = prepareSessionRefreshOptions(options, snapshot);
    // Public results match their own query; reconciliation also needs the accepted scope.
    complete(
      (reconcile ? reconciled : next).then((attempt) =>
        attempt
          ? {
              ...attempt,
              matchesRequestedQuery: isSameSessionListQuery(requested, attempt.options, false),
            }
          : null,
      ),
    );
  });
}

export function retainSessionPaginationWindow(
  options: SessionListOptions,
  offset: number | undefined,
  result: SessionsListResult | null,
  nextResult: SessionsListResult,
  snapshot: SessionGateway["snapshot"],
): SessionListOptions & { limit: number } {
  const ownerFirstPage =
    Boolean(snapshot.selfUser?.id.trim()) && isPrimarySessionListQuery(options);
  const retainedListLimit =
    result?.nextOffset ??
    (result?.limitApplied !== undefined
      ? (offset ?? result.offset ?? 0) + Math.min(result.count, result.limitApplied)
      : ownerFirstPage && result && offset !== undefined
        ? offset + result.sessions.length
        : nextResult.sessions.length);
  // Retain the shared pagination window, excluding owner rows merged ahead of it.
  return {
    ...options,
    limit: Math.max(options.limit ?? DEFAULT_SESSION_LIST_QUERY.limit, retainedListLimit),
  };
}
