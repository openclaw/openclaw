import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY } from "../../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { isConversationConfigChange } from "../../../../src/config/read-dependencies.js";
import type { createDeferredCore } from "../../../../src/shared/deferred.js";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import { SESSIONS_LIST_OWNER_LIMIT } from "../../../../src/shared/session-list-limits.js";
import { isCronSessionDisplayKey } from "../../../../src/shared/session-list-visibility.ts";
import type { SessionAgentActivity } from "../../../../src/shared/session-types.ts";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { createSessionEventRefreshCoordinator } from "./event-refresh-coordinator.ts";
import {
  compareSessionRowsByUpdatedAt,
  rosterReply,
  sessionMatchesArchivedFilter,
} from "./navigation.ts";
import {
  normalizeAgentId,
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
} from "./session-key.ts";
import {
  buildSessionListParams,
  DEFAULT_SESSION_LIST_QUERY,
  normalizeManagedSessionListQuery,
  supportsWorkerKeyFilter,
  type SessionWindowExpiry,
} from "./session-requests.ts";
import {
  hasUnconfirmedChildLinks,
  hasSessionChangedAncestorCoverage,
  createExistingSessionMatcher,
  matchesExistingSession,
  parseSessionChangedEvent,
  type ParsedSessionChangedEvent,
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
import { sessionCandidates, sessionWindowIndex } from "./session-window-index.ts";
import { sidebarChildren } from "./sidebar-placement.ts";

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

export function isSessionListInvalidation(event: GatewayEventFrame): boolean {
  if (event.event !== "users.prefs.changed") {
    return isConversationConfigChange(event);
  }
  const keys = asOptionalRecord(event.payload)?.keys;
  return Array.isArray(keys) && keys.includes(UI_RAIL_SHORTCUTS_PREFERENCE_KEY);
}

export function agentActivityKeys(item: SessionAgentActivity) {
  return [item.reply?.key, ...(item.activeKeys ?? [])];
}

export function canApplySessionListSnapshot(
  result: SessionsListResult | null,
  payload: unknown,
  options: SessionListOptions,
  sortBy: "updatedAt" | "activity" = "updatedAt",
  observedRow?: SessionListRowLookup,
  viewerProfileId?: string,
): boolean {
  const parsed = result && parseSessionChangedEvent(payload);
  if (options.unreadAgentsOnly) {
    if (!result?.unreadAgentIds || !parsed) {
      return false;
    }
    const [info, event, row] = parsed;
    const agentId = info.agentId ?? parseAgentSessionKey(info.key)?.agentId;
    return Boolean(
      agentId &&
      event.catalogChanged !== true &&
      event.phase !== "reset" &&
      info.reason !== "delete" &&
      Array.isArray(event.ancestorSessions) &&
      event.ancestorSessions.length === 0 &&
      !event.ancestorSessionRefs &&
      typeof row.unread === "boolean" &&
      result.unreadAgentIds.includes(normalizeAgentId(agentId)) ===
        (row.unread && row.archived !== true && row.isDock !== true),
    );
  }
  const countsOnly = options.includeOwnerSessionCounts === true;
  if (
    !result ||
    !parsed ||
    options.archivedFilter === "snoozed" ||
    !isPrimarySessionListQuery({
      backgroundOnly: options.backgroundOnly,
      configuredAgentsOnly: options.configuredAgentsOnly,
      activeMinutes: options.activeMinutes,
      group: options.group,
      environmentId: options.environmentId,
      search: options.search,
      excludeDock: options.excludeDock,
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
  // Coverage can inspect a later ancestor before its own turn. Keep those parses local to this check.
  const parsedSnapshots: (ParsedSessionChangedEvent | null)[] = [parsed];
  const snapshotAt = (index: number) =>
    (parsedSnapshots[index] ??= parseSessionChangedEvent(snapshots[index]));
  const coversParent = (parent: GatewaySessionRow) =>
    snapshots.some((_, index) => {
      const info = snapshotAt(index)?.[0];
      return info && matchesExistingSession(parent, info.key, info.agentId);
    });
  let covered = false;
  for (let index = 0; index < snapshots.length; index++) {
    const parsedSnapshot = snapshotAt(index);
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
    if (ownerExecutionChanged) {
      return false;
    }
    const parent = options.spawnedBy;
    if (parent && areUiSessionKeysEquivalent(info.key, parent)) {
      if (index === 0) {
        const raw = source.childSessions;
        if (raw !== undefined && !Array.isArray(raw)) {
          return false;
        }
        let children: readonly unknown[] | undefined = raw;
        if (options.sidebarChildren && source.sidebarMoves) {
          const moves = asOptionalRecord(source.sidebarMoves);
          if (!Array.isArray(moves?.added) || !Array.isArray(moves.removed)) {
            return false;
          }
          children = sidebarChildren({
            childSessions: raw,
            sidebarMoves: { added: moves.added, removed: moves.removed },
          });
        }
        if (
          options.subagentView ||
          !complete ||
          result.hasMore !== false ||
          !Array.isArray(source.childOwnerSessionKeys) ||
          (source.isMain === true && raw === undefined) ||
          (children ?? []).length !== result.sessions.length
        ) {
          return false;
        }
        // Keep the raw length check above. Aliases can collapse to one lookup key.
        const childKeys = new Set<string>();
        for (const key of children ?? []) {
          if (typeof key === "string" && key.trim()) {
            childKeys.add(normalizeDefaultMainSessionAliasForUi(key));
          }
        }
        for (const row of result.sessions) {
          if (!childKeys.has(normalizeDefaultMainSessionAliasForUi(row.key))) {
            return false;
          }
        }
      }
      covered = true;
      continue;
    }
    const candidates = sessionCandidates(result.sessions, info.key);
    let existing =
      (candidates.length
        ? candidates.find(
            createExistingSessionMatcher(info.key, info.agentId ?? options.agentId ?? null),
          )
        : undefined) ?? (countsOnly ? observedRow?.(info.key, info.agentId) : undefined);
    if (!existing && matchesSidebarDestination(options, source.sidebarParentKey)) {
      return false;
    }
    const subagentExcluded =
      (options.excludeSubagents === true || options.excludeSubagentKeys === true) &&
      isSubagentSessionKey(info.key);
    const parentKeys = [
      existing?.spawnedBy ?? source.spawnedBy,
      existing?.controlOwnerSessionKey ?? source.controlOwnerSessionKey,
      existing?.parentSessionKey ?? source.parentSessionKey,
      existing?.sidebarParentKey ?? source.sidebarParentKey,
    ].filter((key): key is string => typeof key === "string" && Boolean(key));
    if (
      (!complete &&
        (isSubagentSessionKey(info.key) ||
          parentKeys.length > 0 ||
          existing?.childSessions?.length)) ||
      !hasSessionChangedAncestorCoverage(
        result.sessions,
        info.key,
        parentKeys,
        complete ? coversParent : undefined,
      )
    ) {
      return false;
    }
    if (
      !countsOnly &&
      (subagentExcluded ||
        (complete && options.excludeCronKeys && isCronSessionDisplayKey(info.key)))
    ) {
      covered = true;
      continue;
    }
    const activity =
      result.hasMore && options.includeAgentActivity ? result.agentActivity : undefined;
    if (
      !existing &&
      (countsOnly || activity?.some((item) => agentActivityKeys(item).includes(info.key)))
    ) {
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
        (options.excludeSideChats === true &&
          excluded.createdSurface === "side-chat" &&
          !excluded.archived) ||
        (options.includeUnknown === false && excluded.kind === "unknown") ||
        !sessionMatchesArchivedFilter(excluded, options.archivedFilter ?? "active") ||
        (options.involvingMe === true && excluded.hiddenFromInvolvingMe === true))
    ) {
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
    if (options.subagentView) {
      return false;
    }
    const windowSize =
      result.nextOffset ?? result.limitApplied ?? options.limit ?? DEFAULT_SESSION_LIST_QUERY.limit;
    if (
      excluded &&
      (!activity || excluded.archived) &&
      result.hasMore === true &&
      sortBy === "updatedAt"
    ) {
      const archived = options.archivedFilter ?? "active";
      const boundary = sessionWindowBoundary(result.sessions, archived, viewerProfileId);
      const last = boundary.rows[windowSize - 1];
      const ownerLast = boundary.owned[Math.min(windowSize, SESSIONS_LIST_OWNER_LIMIT) - 1];
      if (
        (windowSize <= 0 || (last && compareSessionRowsByUpdatedAt(last, excluded) < 0)) &&
        (options.ownerFirst !== true ||
          (viewerProfileId &&
            (excluded.owner?.actor.identity?.type !== "profile" ||
              excluded.owner.actor.identity.id !== viewerProfileId ||
              windowSize <= 0 ||
              (ownerLast && compareSessionRowsByUpdatedAt(ownerLast, excluded) < 0))))
      ) {
        covered = true;
        continue;
      }
    }
    if (!existing && options.ownerId && complete) {
      if (previous?.owner?.actor.id && previous.owner.actor.id !== options.ownerId.trim()) {
        existing = previous;
      }
    }
    const next = reconcileParsedSessionChangedRow(existing, parsedSnapshot, {
      resultAgentId: options.agentId,
      archivedFilter: "all",
    }).admittedRow;
    if (
      !existing ||
      !next ||
      ((existing.sidebarMoves || source.sidebarMoves) &&
        (!complete ||
          JSON.stringify(existing.sidebarMoves) !== JSON.stringify(source.sidebarMoves))) ||
      activity?.some(
        ({ reply }) =>
          reply?.key === info.key && (rosterReply(next)?.timestamp ?? -Infinity) < reply.timestamp,
      ) ||
      !sessionMatchesArchivedFilter(existing, options.archivedFilter ?? "active") ||
      hasUnconfirmedChildLinks(existing, next.childSessions, options.archivedFilter, change) ||
      existing.sessionId !== next.sessionId ||
      existing.kind !== next.kind ||
      (sortBy === "activity" && next.createdVia === "cron") ||
      (options.excludeDock !== false && (existing.isDock === true || next.isDock === true)) ||
      existing.createdSurface !== next.createdSurface ||
      (existing.archived === true) !== (next.archived === true) ||
      (existing.pinned === true) !== (next.pinned === true) ||
      existing.pinnedAt !== next.pinnedAt ||
      existing.snoozedUntil !== next.snoozedUntil ||
      JSON.stringify(existing.owner) !== JSON.stringify(next.owner) ||
      JSON.stringify(existing.createdActor) !== JSON.stringify(next.createdActor) ||
      existing.spawnedBy !== next.spawnedBy ||
      existing.controlOwnerSessionKey !== next.controlOwnerSessionKey ||
      existing.parentSessionKey !== next.parentSessionKey ||
      existing.sidebarRoot !== next.sidebarRoot ||
      existing.sidebarParentKey !== next.sidebarParentKey ||
      existing.sidebarParentHidden !== next.sidebarParentHidden ||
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
          existing.waitingForBackgroundProcess !== next.waitingForBackgroundProcess ||
          existing.hasActiveSubagentRun !== next.hasActiveSubagentRun ||
          existing.status !== next.status ||
          existing.subagentRunState !== next.subagentRunState ||
          existing.visibility !== next.visibility ||
          existing.sharingRole !== next.sharingRole ||
          existing.category !== next.category ||
          existing.classification !== next.classification ||
          (!(existing.label?.trim() && next.label?.trim()) &&
            !(
              (existing.createdActor?.type === "human" ||
                existing.createdActor?.type === "system") &&
              existing.classification !== "heartbeat"
            )))) ||
      (parent &&
        (options.sidebarChildren &&
        (next.sidebarRoot || next.sidebarParentHidden || next.sidebarParentKey)
          ? next.sidebarParentKey !== parent
          : !existing.childOwnerSessionKeys?.includes(parent) ||
            !next.childOwnerSessionKeys?.includes(parent))) ||
      (options.hasBoard !== undefined &&
        (existing.hasBoard !== options.hasBoard || next.hasBoard !== options.hasBoard)) ||
      (options.boardFace !== undefined &&
        (existing.boardFace !== options.boardFace || next.boardFace !== options.boardFace))
    ) {
      return false;
    }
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

type WindowBoundary = {
  archived: NonNullable<SessionListOptions["archivedFilter"]>;
  viewer?: string;
  rows: GatewaySessionRow[];
  owned: GatewaySessionRow[];
};
const boundaries = new WeakMap<GatewaySessionRow[], WindowBoundary>();

function sessionWindowBoundary(
  sessions: GatewaySessionRow[],
  archived: WindowBoundary["archived"],
  viewer?: string,
): WindowBoundary {
  const held = boundaries.get(sessions);
  if (held && held.archived === archived && held.viewer === viewer) {
    return held;
  }
  const rows = sessions.filter((row) => sessionMatchesArchivedFilter(row, archived));
  if (!sessionWindowIndex(sessions).ordered) {
    rows.sort(compareSessionRowsByUpdatedAt);
  }
  const owned = viewer
    ? rows.filter(
        (row) =>
          row.owner?.actor.identity?.type === "profile" && row.owner.actor.identity.id === viewer,
      )
    : [];
  const boundary = { archived, viewer, rows, owned };
  boundaries.set(sessions, boundary);
  return boundary;
}

function crossesSharedSessionWindow(
  result: SessionsListResult,
  existing: GatewaySessionRow,
  next: GatewaySessionRow,
  windowSize: number,
): boolean {
  if (
    next.updatedAt === existing.updatedAt ||
    result.hasMore === false ||
    result.sessions.length <= windowSize
  ) {
    return false;
  }
  const rankUpperBound = (target: GatewaySessionRow) => {
    let rank = result.sessions.length;
    for (const row of result.sessions) {
      if (compareSessionRowsByUpdatedAt(row, target) <= 0) {
        continue;
      }
      rank -= 1;
      if (rank < windowSize) {
        break;
      }
    }
    return rank;
  };
  return rankUpperBound(existing) > windowSize && rankUpperBound(next) < windowSize;
}

export function isForegroundReplacement(options: SessionRefreshOptions): boolean {
  return options.append !== true && options.backgroundHydrate !== true;
}

export function sessionListAgentMatcher(agentId?: string | null) {
  const normalized = agentId ? normalizeAgentId(agentId) : null;
  return (queryAgentId?: string | null) =>
    !normalized || !queryAgentId?.trim() || normalizeAgentId(queryAgentId) === normalized;
}

function matchesSidebarDestination(scope: SessionListScope, key: unknown) {
  return Boolean(
    scope.spawnedBy &&
    (scope.sidebarChildren || scope.source === "sidebar") &&
    typeof key === "string" &&
    areUiSessionKeysEquivalent(key, scope.spawnedBy),
  );
}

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
  const comparisonKey = normalizeDefaultMainSessionAliasForUi(info?.key);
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
      return scope.includeOwnerSessionCounts === true && countWithoutAncestry;
    }
    if (!parent || !info) {
      return true;
    }
    if (
      matchesSidebarDestination(scope, source?.sidebarParentKey) ||
      (result && comparisonKey && sessionWindowIndex(result.sessions).byKey.has(comparisonKey)) ||
      owners.some((owner) => typeof owner === "string" && areUiSessionKeysEquivalent(owner, parent))
    ) {
      return true;
    }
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
  requiresRoster: boolean;
  bootstrap?: boolean;
  errorOwner: { options: SessionRefreshOptions; isCurrent?: () => boolean };
  completions: Array<{
    options: SessionRefreshOptions;
    requiresRoster?: boolean;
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
    current.errorOwner = next.errorOwner;
  }
  current.requiresRoster = current.requiresRoster && next.requiresRoster;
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
  retainSnapshot: boolean;
  warmPrimary?: boolean;
  key: string;
  query: ReturnType<typeof normalizeManagedSessionListQuery>;
  retainedLimit: number;
  receivedKeys: Set<string>;
  startupRetryAttempt: number;
  deniedConnectionEpoch: number | null;
  readGeneration: number;
  readRevision: number;
  coordinator: ReturnType<typeof createSessionEventRefreshCoordinator>;
  pending: Promise<void> | null;
  failedReplacement?: boolean;
  reads: Set<SessionListRead>;
  queued: ManagedSessionListRefresh | null;
};

export function sessionListsNeedingEventRefresh(
  lists: Iterable<ManagedSessionList>,
  payload: unknown,
  matches: ReturnType<typeof sessionListEventMatcher>,
  observedRow: SessionListRowLookup,
  connectionEpoch: number | null,
  gateway: SessionGateway["snapshot"],
): Set<ManagedSessionList> {
  const invalidated = new Set<ManagedSessionList>();
  let lastKey: string | undefined;
  let lastAgent: string | null | undefined;
  let lastRow: GatewaySessionRow | undefined;
  const lookup: SessionListRowLookup = (key, agentId) => {
    if (key !== lastKey || agentId !== lastAgent) {
      lastKey = key;
      lastAgent = agentId;
      lastRow = observedRow(key, agentId);
    }
    return lastRow;
  };
  for (const entry of lists) {
    if (
      matches(entry.query, entry.snapshot.result) &&
      (entry.connectionEpoch !== connectionEpoch ||
        entry.snapshot.error !== null ||
        (entry.scope.unreadAgentsOnly && entry.snapshot.loading) ||
        !canApplySessionListSnapshot(
          entry.snapshot.result,
          payload,
          negotiatedSessionList(entry.scope, gateway),
          "updatedAt",
          lookup,
          gateway.selfUser?.id,
        ))
    ) {
      invalidated.add(entry);
    }
  }
  return invalidated;
}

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

export function negotiatedSessionList<
  T extends { excludeSubagentKeys?: boolean; excludeCronKeys?: boolean },
>(options: T, gateway: SessionGateway["snapshot"]) {
  if (
    (options.excludeSubagentKeys === undefined && options.excludeCronKeys === undefined) ||
    supportsWorkerKeyFilter(gateway)
  ) {
    return options;
  }
  const copy = { ...options };
  delete copy.excludeSubagentKeys;
  delete copy.excludeCronKeys;
  return copy;
}

export function isPrimarySessionListQuery(options: SessionListScope): boolean {
  if (
    options.backgroundOnly ||
    options.unreadAgentsOnly ||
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
    !query.environmentId &&
    query.involvingMe !== true &&
    query.includeOwnerSessionCounts !== true &&
    query.excludeSubagents !== true &&
    query.excludeSubagentKeys !== true &&
    query.excludeCron !== true &&
    query.excludeCronKeys !== true &&
    query.excludeSystem !== true &&
    query.excludeDock !== false &&
    query.excludeSideChats !== true &&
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
  return {
    ...options,
    limit: Math.max(options.limit ?? DEFAULT_SESSION_LIST_QUERY.limit, retainedListLimit),
  };
}
