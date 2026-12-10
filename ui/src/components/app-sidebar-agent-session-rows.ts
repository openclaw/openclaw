import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import {
  filterVisibleSessionRows,
  sessionMatchesArchivedFilter,
} from "../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
  resolveUiDefaultAgentId,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";
import { projectSidebarAgentVisibility } from "./app-sidebar-session-archive-visibility.ts";
import {
  collectCategorizedChildRootRows,
  collectSidebarSessionRowsByKey,
  findSidebarSessionInTree,
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import { applySidebarSessionOwnerFilter } from "./app-sidebar-session-ownership.ts";
import {
  collectPromotedMainChildRows,
  collectSidebarSessionChildKeys,
} from "./app-sidebar-session-parent.ts";
import { projectSessionTree } from "./app-sidebar-session-tree.ts";
import {
  type SidebarSavedPinTime,
  SIDEBAR_SESSION_NO_ATTENTION,
  summarizeSidebarSessionAttention,
  type SidebarRecentSession,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import {
  sidebarInitialChildLoading,
  type SidebarProjectionMemo,
} from "./sidebar-projection-cache.ts";

type AgentSessionRowsHost = {
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  readonly sessionDataContext:
    | Pick<ApplicationContext, "agents" | "gateway" | "sessions">
    | undefined;
  readonly sessionData: SessionDataOwner;
  selectedAgentMainSessionKey(agentId: string): string;
  readonly sessionsShowCron: boolean;
  readonly sessionsShowSystem: boolean;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  readonly sessionsStatusFilter: SidebarSessionStatusFilter;
  readonly sessionInvolvingMeFilterActive: boolean;
};

export function sidebarSessionVisibilityOptions(
  host: Pick<
    AgentSessionRowsHost,
    "sessionsShowCron" | "sessionsShowSystem" | "sessionsStatusFilter"
  >,
  agentId: string,
  defaultAgentId = agentId,
  filterByAgent = false,
) {
  return {
    agentId,
    defaultAgentId,
    filterByAgent,
    showCron: host.sessionsShowCron,
    showSystem: host.sessionsShowSystem,
    archivedFilter: host.sessionsStatusFilter,
  };
}

export function projectSidebarAgentSessionRows({
  host,
  navigationState,
  selected,
  agentIds,
  result,
  compareSessions,
  resolveAttention,
}: {
  host: AgentSessionRowsHost;
  navigationState: SidebarSessionNavigationState;
  selected: string;
  agentIds: readonly string[];
  result?: SessionsListResult | null;
  compareSessions: (a: GatewaySessionRow, b: GatewaySessionRow) => number;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
}): SidebarRecentSession[] {
  const grouped = result !== undefined;
  const allAgents = grouped || host.sessionData.sessionsAgentId === null;
  const defaultAgentId = resolveUiDefaultAgentId({
    agentsList: host.sessionDataContext?.agents.state.agentsList,
    hello: host.sessionDataContext?.gateway.snapshot.hello,
  });
  const allowedAgents = new Set(agentIds);
  const inScope = (row: GatewaySessionRow) =>
    !grouped || allowedAgents.has(resolveUiSessionRowAgentId(row, defaultAgentId));
  const lineageRoot = host.sessionData.activeSessionLineageRoot;
  const knownRows = grouped
    ? collectSidebarSessionRowsByKey({
        rows: [...(lineageRoot ? [lineageRoot] : []), ...navigationState.visibleSessionRows],
        childRowsByParent: host.sessionData.childSessionRowsByParent,
      })
    : null;
  const loadedAgentId = normalizeAgentId(host.sessionData.sessionsAgentId ?? "");
  const routeAgentId = normalizeAgentId(navigationState.selectedAgentId);
  const visibilityOptions = sidebarSessionVisibilityOptions(
    host,
    selected,
    defaultAgentId,
    !allAgents,
  );
  const visibility = projectSidebarAgentVisibility(
    host,
    selected,
    (grouped ? result : host.sessionData.resultForAgent(selected))?.sessions ?? [],
    allAgents
      ? (key) => resolveUiSessionRowAgentId(knownRows?.get(key) ?? { key }, defaultAgentId)
      : undefined,
  );
  const { childSessionRowsByParent, isSessionHidden, isChildSessionVisible, rows } = visibility;
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));
  const sessionRowsByKey = collectSidebarSessionRowsByKey({
    rows,
    childRowsByParent: childSessionRowsByParent,
  });
  // Home belongs to its navigation entry (the agent header in team mode), never a session row.
  const canonicalMainKeys = agentIds.map((agentId) => host.selectedAgentMainSessionKey(agentId));
  const isMainSession = (key: string) =>
    canonicalMainKeys.some((mainKey) => areUiSessionKeysEquivalent(key, mainKey));
  const rootRows =
    !allAgents && selected === routeAgentId && selected === loadedAgentId
      ? navigationState.visibleSessionRows.flatMap((session) => {
          const row = rowsByKey.get(session.key);
          return row ? [row] : [];
        })
      : filterVisibleSessionRows(rows.filter(inScope), visibilityOptions).toSorted(compareSessions);
  const lineageAgentId = normalizeAgentId(
    parseAgentSessionKey(lineageRoot?.key ?? "")?.agentId ?? "",
  );
  // Selection supplements pagination, never Gateway-owned involvement membership.
  // Owner filtering and catalog placement run after the complete tree is built.
  const selectedFallback = navigationState.visibleSessionRows.find(
    (session) =>
      (grouped ? inScope(session) : selected === routeAgentId || lineageAgentId === selected) &&
      session.key === navigationState.activeRowKey &&
      (!host.sessionInvolvingMeFilterActive || rowsByKey.has(session.key)) &&
      !isSessionHidden(session) &&
      !isMainSession(session.key),
  );
  const mainSessionKeys = new Set(canonicalMainKeys);
  const scopedRootRows = rootRows.filter((row) => !isMainSession(row.key));
  const lineageRouteAgentId = normalizeAgentId(
    parseAgentSessionKey(navigationState.routeSessionKey)?.agentId ?? "",
  );
  if (
    lineageRoot &&
    (!host.sessionInvolvingMeFilterActive || rowsByKey.has(lineageRoot.key)) &&
    !isSessionHidden(lineageRoot) &&
    (areUiSessionKeysEquivalent(lineageRoot.key, navigationState.routeSessionKey) ||
      sessionMatchesArchivedFilter(lineageRoot, host.sessionsStatusFilter)) &&
    (grouped
      ? inScope(lineageRoot)
      : lineageAgentId === selected || lineageRouteAgentId === selected) &&
    !isMainSession(lineageRoot.key) &&
    !scopedRootRows.some((row) => row.key === lineageRoot.key)
  ) {
    scopedRootRows.push(lineageRoot);
  }
  // Supplemental children obey Gateway-owned involvement in every sidebar mode;
  // the shared window also includes archives that need the selected status filter.
  const visibleRowsByKey = new Map(
    [...sessionRowsByKey].filter(
      ([key, row]) =>
        (!grouped || sessionMatchesArchivedFilter(row, host.sessionsStatusFilter)) &&
        (!host.sessionInvolvingMeFilterActive || rowsByKey.has(key)),
    ),
  );
  const sessions = host.sessionDataContext?.sessions;
  const grouping = host.effectiveSessionsGrouping();
  let canonicalRows: Map<GatewaySessionRow, GatewaySessionRow> | undefined;
  if (
    !grouped &&
    (grouping === "category" || grouping === "none") &&
    sessions?.sidebarRootPreviewRevision
  ) {
    for (const row of rows) {
      if (row.sidebarRoot || !visibleRowsByKey.has(row.key) || !sessions.sidebarRootPreview(row)) {
        continue;
      }
      const preview = { ...row, sidebarRoot: true };
      (canonicalRows ??= new Map()).set(preview, row);
      visibleRowsByKey.set(row.key, preview);
    }
  }
  // A directly opened Home can live only in the accepted lineage descriptor,
  // outside the bounded roster. Its links still own loading and child placement.
  if (
    lineageRoot &&
    isMainSession(lineageRoot.key) &&
    areUiSessionKeysEquivalent(lineageRoot.key, navigationState.routeSessionKey) &&
    ![...visibleRowsByKey.keys()].some((key) => areUiSessionKeysEquivalent(key, lineageRoot.key))
  ) {
    visibleRowsByKey.set(lineageRoot.key, lineageRoot);
  }
  if (grouped) {
    // Keep the existing current-route/lineage exceptions independently of the
    // bounded shared window and its ordinary status-filtered members.
    for (const row of [...scopedRootRows, ...(selectedFallback ? [selectedFallback] : [])]) {
      visibleRowsByKey.set(row.key, row);
    }
  }
  if (grouped || host.sessionInvolvingMeFilterActive) {
    for (const [key, row] of visibleRowsByKey) {
      const childSessions = row.childSessions?.filter(
        (childKey) =>
          visibleRowsByKey.has(childKey) ||
          (!host.sessionInvolvingMeFilterActive && !sessionRowsByKey.has(childKey)),
      );
      if (childSessions && childSessions.length !== row.childSessions?.length) {
        visibleRowsByKey.set(key, { ...row, childSessions });
      }
    }
  }
  const reachableKeys = grouped
    ? new Set(
        [
          ...rowsByKey.keys(),
          ...scopedRootRows.map((row) => row.key),
          ...(selectedFallback ? [selectedFallback.key] : []),
          ...(lineageRoot &&
          areUiSessionKeysEquivalent(lineageRoot.key, navigationState.routeSessionKey)
            ? [lineageRoot.key]
            : []),
        ].map(normalizeDefaultMainSessionAliasForUi),
      )
    : null;
  const childKeysByParent = collectSidebarSessionChildKeys(visibleRowsByKey, mainSessionKeys);
  if (reachableKeys) {
    for (const key of reachableKeys) {
      for (const child of childKeysByParent.get(key) ?? []) {
        reachableKeys.add(normalizeDefaultMainSessionAliasForUi(child));
      }
    }
  }
  const sessionCandidateRows = [...visibleRowsByKey.values()].filter(
    (row) =>
      !isSubagentSessionKey(row.key) &&
      !isMainSession(row.key) &&
      inScope(row) &&
      (!reachableKeys || reachableKeys.has(normalizeDefaultMainSessionAliasForUi(row.key))),
  );
  const categorizedChildRows = collectCategorizedChildRootRows({
    rows: sessionCandidateRows,
    scopedRoots: scopedRootRows,
    visibilityOptions,
  });
  scopedRootRows.push(...categorizedChildRows);
  const scopedRootKeys = new Set(scopedRootRows.map((row) => row.key));
  const promotedRows = collectPromotedMainChildRows({
    rows: sessionCandidateRows,
    childKeysByParent,
    archivedFilter: host.sessionsStatusFilter,
    mainSessionKeys,
    scopedRootKeys,
    showCron: host.sessionsShowCron,
    showSystem: host.sessionsShowSystem,
  });
  for (const row of promotedRows) {
    if (!scopedRootKeys.has(row.key)) {
      scopedRootKeys.add(row.key);
      scopedRootRows.push(row);
    }
  }
  const orderedRootRows =
    promotedRows.length > 0 || categorizedChildRows.length > 0
      ? scopedRootRows.toSorted(compareSessions)
      : scopedRootRows;
  const roots = grouped
    ? orderedRootRows.filter((row) => visibleRowsByKey.has(row.key))
    : orderedRootRows;
  // Owner filtering and catalog placement consume the complete tree;
  // dropping a parent first would orphan or lose matching descendants.
  const projected = projectSessionTree({
    mainSessionKeys,
    grouping,
    roots: canonicalRows
      ? roots.map((row) => {
          const preview = visibleRowsByKey.get(row.key);
          return preview && canonicalRows?.has(preview) ? preview : row;
        })
      : roots,
    rowsByKey: visibleRowsByKey,
    childKeysByParent,
    loadingChildKeys: sidebarInitialChildLoading(host.sessionData),
    isChildSessionVisible,
    compareSessions,
    resolveAttention,
    toSidebarSession: canonicalRows
      ? (row, isChild) => navigationState.toSidebarSession(canonicalRows?.get(row) ?? row, isChild)
      : navigationState.toSidebarSession,
  });
  if (
    selectedFallback &&
    !isSubagentSessionKey(selectedFallback.key) &&
    (!grouped || visibleRowsByKey.has(selectedFallback.key)) &&
    !findSidebarSessionInTree(projected, (row) => row.key === selectedFallback.key)
  ) {
    projected.unshift(navigationState.toSidebarSession(selectedFallback));
  }
  return projected;
}

export type SidebarHomeSession = SidebarRecentSession & {
  /** Filtered metadata is distinct from the always-available Home navigation and child discovery. */
  metadataVisible: boolean;
};

type ReferenceHost = Pick<
  AgentSessionRowsHost,
  | "effectiveSessionsGrouping"
  | "sessionDataContext"
  | "sessionData"
  | "gatewayTimeForSavedPin"
  | "sessionsStatusFilter"
  | "sessionsShowSystem"
  | "selectedAgentMainSessionKey"
>;

function prepareReferenceScope(
  host: ReferenceHost,
  agentId: string,
  result: SessionsListResult | null,
  involvingMe: boolean,
  mainSessionKeys: ReadonlySet<string>,
  involvedChildren?: readonly GatewaySessionRow[],
) {
  const sourceRows = result?.sessions ?? [];
  const now = Date.now();
  const visibility = projectSidebarAgentVisibility(
    host,
    agentId,
    involvingMe
      ? [...sourceRows, ...(involvedChildren ?? [])].filter((row) => !row.hiddenFromInvolvingMe)
      : sourceRows,
  );
  const involvedKeys = involvingMe ? new Set(visibility.rows.map((row) => row.key)) : null;
  const rowsByKey = collectSidebarSessionRowsByKey({
    rows: visibility.rows,
    childRowsByParent: visibility.childSessionRowsByParent,
  });
  let until = Infinity;
  for (const rows of [
    sourceRows,
    involvedChildren ?? [],
    ...Object.values(host.sessionData.childSessionRowsByParent),
  ]) {
    for (const row of rows) {
      for (const deadline of [row.snoozedUntil, row.agentStatus?.expiresAt]) {
        if (deadline !== undefined && deadline > now) {
          until = Math.min(until, deadline);
        }
      }
    }
  }
  let childKeysByParent: ReturnType<typeof collectSidebarSessionChildKeys> | undefined;
  return {
    until,
    visibility,
    involvedKeys,
    rowsByKey,
    childKeys: () =>
      (childKeysByParent ??= collectSidebarSessionChildKeys(rowsByKey, mainSessionKeys)),
  };
}

export type SidebarReferenceMemo = SidebarProjectionMemo<ReturnType<typeof prepareReferenceScope>>;

export function sidebarReferenceScope(
  host: ReferenceHost,
  agentId: string,
  result: SessionsListResult | null | undefined,
  referenceMemo?: SidebarReferenceMemo,
  involvingMe = false,
  involvedChildren?: readonly GatewaySessionRow[],
  mainSessionKeys: ReadonlySet<string> = new Set([host.selectedAgentMainSessionKey(agentId)]),
) {
  const roster = result !== undefined ? result : host.sessionData.resultForAgent(agentId);
  const children = involvedChildren?.length ? involvedChildren : undefined;
  const prepare = () =>
    prepareReferenceScope(host, agentId, roster, involvingMe, mainSessionKeys, children);
  return referenceMemo
    ? referenceMemo.read(
        () => [agentId, roster, involvingMe, children, ...mainSessionKeys],
        prepare,
        undefined,
        (cached) => Date.now() < cached.until,
      )
    : prepare();
}

/** Explicit references use the same tree and lifecycle visibility as Home. */
export function projectSidebarSessionReference({
  host,
  row,
  agentId,
  result,
  navigationState,
  resolveAttention,
  mainSessionKeys = new Set([host.selectedAgentMainSessionKey(agentId)]),
  involvingMe = false,
  involvedChildren,
  referenceMemo,
  ownerId,
}: {
  host: ReferenceHost;
  row: GatewaySessionRow;
  agentId: string;
  result?: SessionsListResult | null;
  navigationState: SidebarSessionNavigationState;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
  mainSessionKeys?: ReadonlySet<string>;
  involvingMe?: boolean;
  involvedChildren?: readonly GatewaySessionRow[];
  referenceMemo?: SidebarReferenceMemo;
  ownerId?: string | null;
}) {
  const scope = sidebarReferenceScope(
    host,
    agentId,
    result,
    referenceMemo,
    involvingMe,
    involvedChildren,
    mainSessionKeys,
  );
  const { visibility, involvedKeys } = scope;
  const scopedRow = { ...row, agentId, sidebarRoot: true };
  const own = navigationState.toSidebarSession(scopedRow);
  const listedChildren = scope.rowsByKey.get(row.key)?.childSessions;
  // Pinning removes incoming links to this root. All other links are shared
  // unless its descriptor supplies a different ordered list of children.
  const sharedLinks =
    row.archived === true ||
    listedChildren === row.childSessions ||
    ((listedChildren?.length ?? 0) === (row.childSessions?.length ?? 0) &&
      (row.childSessions ?? []).every((key, index) => key === listedChildren?.[index]));
  const rowsByKey = sharedLinks
    ? scope.rowsByKey
    : new Map(scope.rowsByKey).set(row.key, scopedRow);
  const projected = projectSessionTree({
    roots: [scopedRow],
    grouping: host.effectiveSessionsGrouping(),
    mainSessionKeys,
    rowsByKey,
    childKeysByParent: row.archived ? undefined : sharedLinks ? scope.childKeys() : undefined,
    loadingChildKeys: sidebarInitialChildLoading(host.sessionData),
    isChildSessionVisible: (parent, key, child) =>
      key !== row.key &&
      (!involvedKeys || involvedKeys.has(key)) &&
      visibility.isChildSessionVisible(parent, key, child),
    resolveAttention,
    toSidebarSession: (session, isChild) =>
      isChild ? navigationState.toSidebarSession(session, true) : own,
  })[0]!;
  const session = ownerId
    ? applySidebarSessionOwnerFilter({
        projected: [projected],
        ownerFacet: [],
        selectedOwnerId: ownerId,
      }).rows[0]!
    : projected;
  return {
    session,
    own,
    visibility,
    getRow: (key: string) => (key === row.key ? scopedRow : rowsByKey.get(key)),
  };
}

/** Home is a navigation root even when its persisted lineage points to itself. */
export function projectSidebarHomeSession({
  host,
  row,
  agentId,
  result,
  navigationState,
  resolveAttention,
}: {
  host: AgentSessionRowsHost & { readonly sessionOwnerFilterId: string | null };
  row: GatewaySessionRow;
  agentId: string;
  result?: SessionsListResult | null;
  navigationState: SidebarSessionNavigationState;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
}): SidebarHomeSession {
  const {
    session: home,
    own,
    visibility,
  } = projectSidebarSessionReference({
    host,
    row,
    agentId,
    result,
    navigationState,
    resolveAttention,
    mainSessionKeys: new Set([row.key, host.selectedAgentMainSessionKey(agentId)]),
  });
  if (result === undefined) {
    return { ...home, metadataVisible: true };
  }
  const metadataVisible =
    row.kind !== "unknown" &&
    sessionMatchesArchivedFilter(row, host.sessionsStatusFilter) &&
    !visibility.isSessionHidden(row) &&
    (!host.sessionInvolvingMeFilterActive ||
      result?.sessions.some((candidate) => areUiSessionKeysEquivalent(candidate.key, row.key)) ===
        true) &&
    applySidebarSessionOwnerFilter({
      projected: [own],
      ownerFacet: result?.owners,
      selectedOwnerId: host.sessionOwnerFilterId,
      self: host.sessionDataContext?.gateway.snapshot.selfUser,
    }).rows.length > 0;
  // Team mode promotes persistent Home children, so the header must not count them twice.
  return {
    ...home,
    ...home.subagentSummary,
    metadataVisible,
    // The agent avatar is the header identity: no session icon, channel avatar,
    // or creator/archiver chip beside it. Ownership still drives the owner filter above.
    icon: undefined,
    channelAvatarUrl: undefined,
    owner: undefined,
    archivedBy: undefined,
    attention: summarizeSidebarSessionAttention([
      own.attention,
      home.subagentSummary?.attention ?? SIDEBAR_SESSION_NO_ATTENTION,
    ]),
    workspaceConflictCount:
      (own.workspaceConflictCount ?? 0) + (home.subagentSummary?.workspaceConflictCount ?? 0) ||
      undefined,
  };
}
