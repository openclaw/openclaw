import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { personalSessionPinKeys } from "../app-navigation.ts";
import { isSessionRouteId, type RouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { i18n } from "../i18n/index.ts";
import type { SidebarOutboxSummary } from "../lib/chat/outbox-store-projection.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import type { SidebarSessionSection, SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import {
  filterVisibleSessionRows,
  resolveSessionNavigationRoute,
} from "../lib/sessions/navigation.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  projectSidebarHomeSession,
  type SidebarHomeSession,
} from "./app-sidebar-agent-session-rows.ts";
import {
  NO_SIDEBAR_ROUTE_SELECTION,
  resolveSidebarRouteSelection,
  sameSidebarRouteSelection,
  sidebarRouteOpensDraft,
  trackSidebarRouteSelection,
  type SidebarRouteRowFlags,
  type SidebarRouteSelection,
} from "./app-sidebar-route-selection.ts";
import type { SidebarSessionCatalog } from "./app-sidebar-session-catalogs.ts";
import { findActiveSidebarLineageRow } from "./app-sidebar-session-lookup.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import {
  buildSidebarSessionNavigationState,
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import type {
  SidebarSessionProjection,
  SidebarVisibleSections,
} from "./app-sidebar-session-projection.ts";
import { projectSidebarSnoozeCatalogs } from "./app-sidebar-session-snooze-visibility.ts";
import {
  canWriteSidebarGroups,
  type SidebarSavedPinTime,
  isListedInPinnedSection,
  sidebarPinnedSessionRows,
  type SidebarPinZone,
  type SidebarEmptyGroupsMode,
  type SidebarRecentSession,
  type SidebarSessionSortMode,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import {
  sidebarInitialChildLoading,
  type SidebarProjectionMemo,
  type SidebarSessionRowProjection,
} from "./sidebar-projection-cache.ts";

export type SidebarProjectionHost = Parameters<typeof canWriteSidebarGroups>[0] & {
  readonly sessionData: SessionDataOwner;
  readonly gatewayPinTime?: number;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  readonly sessionDataContext: ApplicationContext | undefined;
  readonly sessionProjection: SidebarSessionProjection;
  readonly sidebarAgentsMode: "chip" | "roster";
  readonly rosterSessionSource: {
    result: SessionsListResult | null;
    agentIds: readonly string[];
    collapsedAgentIds: ReadonlySet<string>;
  } | null;
  readonly activeRouteId?: RouteId;
  readonly sessionSortMode: SidebarSessionSortMode;
  readonly sessionsStatusFilter: SidebarSessionStatusFilter;
  readonly sessionsRunningOnly: boolean;
  readonly sessionsEmptyGroupsMode: SidebarEmptyGroupsMode;
  readonly sessionsNestProjectGroups: boolean;
  readonly sessionsShowCron: boolean;
  readonly sessionsShowSystem: boolean;
  readonly sessionsShowPreview: boolean;
  readonly sidebarEntries: readonly string[];
  readonly narration: Pick<SidebarNarration, "read"> | null;
  readonly sidebarLiveActivity: boolean;
  readonly collapsedSessionSections: ReadonlySet<string>;
  readonly sessionOwnershipVisibility: { readonly filters: boolean };
  readonly sessionOrganizer: {
    readonly draggingSession: SidebarRecentSession | null;
    readonly draggingPinToOther: boolean;
  };
  readonly hiddenSessionCatalogIds: ReadonlySet<string>;
  readonly sessionOwnerFilterId: string | null;
  readonly sessionOwnerFilterActive: boolean;
  readonly sessionInvolvingMeFilterActive: boolean;
  readonly storedOutboxes: SidebarOutboxSummary | undefined;
  resolveSessionAttention: Parameters<typeof projectSidebarHomeSession>[0]["resolveAttention"];
  getRouteSessionKey(): string;
  getSessionNavigationState(): SidebarSessionNavigationState;
  sidebarNavigationRoute(): SidebarNavigationRoute;
  sidebarRouteSelection(): SidebarRouteSelection;
  effectiveSessionSortMode(): SidebarSessionSortMode;
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  expandedAgentId(): string;
  sessionNavigationAgentId(session: Pick<SidebarRecentSession, "key" | "agentId">): string;
  runningHomeSession(agentId: string): SidebarRecentSession | null;
  selectedAgentMainSessionKey(agentId: string): string;
  knownSessionGroups(): string[];
  knownSectionOrder(): string[];
  visibleSessionCatalogs(): SessionDataOwner["sessionCatalogs"];
  reconciledSidebarZone(rows: SidebarRecentSession[]): SidebarPinZone;
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
};

/** The route as the sidebar list sees it; see readSidebarNavigationRoute. */
export type SidebarNavigationRoute = ReturnType<typeof resolveSessionNavigationRoute> & {
  /** The key navigation resolves `currentSessionKey` from. */
  sessionKey: string;
  /** Whether the current session's row is highlighted (a session route, not mid-create). */
  highlight: boolean;
  /**
   * A session route loading its destination (the shell clears its key meanwhile): the list
   * stays as it was for the previous route, and no row is current.
   */
  loading: boolean;
};

function sidebarSessionDefaults(context: ApplicationContext | undefined) {
  return {
    agentsList: context?.agents.state.agentsList,
    hello: context?.gateway.snapshot.hello,
    assistantAgentId:
      context?.agentSelection.state.selectedId ?? context?.gateway.snapshot.assistantAgentId,
  };
}

function sidebarNavigationResult(host: SidebarProjectionHost) {
  const roster = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
  return roster?.result ?? host.sessionData.sessionsResult;
}

/**
 * The current session as the sidebar treats it: the route's, or while a new chat is being
 * created, the Gateway's. Resolved once per route or list change.
 */
export function readSidebarNavigationRoute(
  host: SidebarProjectionHost,
  memos: {
    resolved: SidebarProjectionMemo<ReturnType<typeof resolveSessionNavigationRoute>>;
    route: SidebarProjectionMemo<SidebarNavigationRoute>;
  },
): SidebarNavigationRoute {
  const context = host.sessionDataContext;
  const routeSessionKey = host.getRouteSessionKey();
  const pending = context?.chatSubmissions?.readCreate();
  const creating =
    pending?.creation.admitted === false && pending.creation.sessionKey === routeSessionKey;
  const routeKey = creating ? (context?.gateway.snapshot.sessionKey ?? "") : routeSessionKey;
  const sessionRoute = isSessionRouteId(host.activeRouteId);
  const result = sidebarNavigationResult(host);
  const defaults = sidebarSessionDefaults(context);
  const resolve = (sessionKey: string) =>
    memos.resolved.read(
      () => [
        sessionKey,
        result,
        defaults.agentsList,
        defaults.hello,
        defaults.assistantAgentId,
        host.sessionsShowCron,
        host.sessionsShowSystem,
        host.sessionsStatusFilter,
      ],
      () =>
        resolveSessionNavigationRoute({
          ...defaults,
          result,
          sessionKey,
          showCron: host.sessionsShowCron,
          showSystem: host.sessionsShowSystem,
          archivedFilter: host.sessionsStatusFilter,
        }),
    );
  // A session route without a key is loading its destination or shows a notice. While the
  // previous session is still listed on its own (under the current filters), it is held, so
  // the list stays put, and no row is current. Otherwise the empty key resolves as before, so
  // nothing hidden stays listed for a notice that never settles.
  const previous = memos.route.current;
  const held = sessionRoute && !routeKey && previous ? resolve(previous.sessionKey) : undefined;
  const loading = held?.listed === true;
  const sessionKey = loading ? previous!.sessionKey : routeKey;
  const resolved = loading ? held! : resolve(routeKey);
  const highlight = sessionRoute && !creating && !loading;
  return memos.route.read(
    () => [resolved, sessionKey, highlight, loading],
    () => ({ ...resolved, sessionKey, highlight, loading }),
  );
}

/**
 * Which rows the route marks, keeping its identity while the answer holds so readers keyed
 * on it (sections, the row flag projection) stay put.
 */
export function readSidebarRouteSelection(
  host: SidebarProjectionHost,
  memo: SidebarProjectionMemo<SidebarRouteSelection>,
): SidebarRouteSelection {
  const route = host.sidebarNavigationRoute();
  const navigation = host.getSessionNavigationState();
  const context = host.sessionDataContext;
  const defaults = sidebarSessionDefaults(context);
  const previous = memo.current;
  const next = memo.read(
    () => [
      route,
      navigation.visibleSessionRows,
      defaults.agentsList,
      defaults.hello,
      defaults.assistantAgentId,
      host.sessionData.sessionsAgentId,
    ],
    () => {
      const selection = route.loading
        ? NO_SIDEBAR_ROUTE_SELECTION
        : resolveSidebarRouteSelection({
            currentSessionKey: route.currentSessionKey,
            highlight: route.highlight,
            visibleSessionRows: navigation.visibleSessionRows,
            defaults,
            sessionsAgentId: host.sessionData.sessionsAgentId,
          });
      return previous && sameSidebarRouteSelection(previous, selection) ? previous : selection;
    },
  );
  return next;
}

/** Whether a row with a draft is the open conversation; tracks the routed rows. */
export function readSidebarRouteOpensDraft(
  host: SidebarProjectionHost & {
    readonly routeFlags: Readonly<Record<string, SidebarRouteRowFlags | undefined>>;
  },
  row: Pick<GatewaySessionRow, "key" | "agentId">,
): boolean {
  return sidebarRouteOpensDraft(
    trackSidebarRouteSelection(host),
    row,
    sidebarSessionDefaults(host.sessionDataContext),
    host.sessionData.sessionsAgentId,
  );
}

/**
 * Inputs of the navigation state. A current session listed on its own merits leaves the list
 * unchanged, so only its agent keys the state; an unlisted one (and the lineage rows that may
 * stand in for it) enters the list and keys it too.
 */
export function sidebarNavigationInputs(
  host: SidebarProjectionHost,
  result: SessionsListResult | null,
  /** Rows only: the route's rows are listed members, so the rows hold for any route. */
  stableSelection = false,
) {
  const data = host.sessionData;
  const context = host.sessionDataContext;
  const route = host.sidebarNavigationRoute();
  const listed = route.listed || stableSelection;
  return [
    context,
    result,
    Boolean(host.sidebarAgentsMode === "roster" && host.rosterSessionSource),
    data.sessionsAgentId,
    data.sessionResultsByAgent,
    route.selectedAgentId,
    listed ? null : route.currentSessionKey,
    listed ? null : data.activeSessionLineageRoot,
    listed ? null : data.activeSessionLineageSelectedRow,
    data.childSessionRowsByParent,
    sidebarInitialChildLoading(data),
    context?.agentSelection.state.selectedId,
    context?.gateway.snapshot.assistantAgentId,
    context?.agents.state.agentsList,
    context?.gateway.snapshot.hello,
    context?.gateway.snapshot.selfUser?.id,
    context?.sessions,
    context?.sessions.revision,
    host.sessionSortMode,
    host.effectiveSessionsGrouping() === "category",
    host.sessionProjection.createdOrderRevision,
    host.sessionsShowCron,
    host.sessionsShowSystem,
    host.sessionsStatusFilter,
    host.resolveSessionAttention,
    host.storedOutboxes,
    i18n.getLocale(),
  ];
}

export function memoizedSidebarSections(
  memo: SidebarProjectionMemo<SidebarVisibleSections>,
  host: SidebarProjectionHost,
  rows: SidebarRecentSession[],
  catalogs: SidebarSessionCatalog[],
  rosterLimits: ReadonlyMap<string, number>,
): SidebarVisibleSections {
  const context = host.sessionDataContext;
  const scopeAgentId = host.sidebarAgentsMode === "roster" ? "*" : host.expandedAgentId();
  const roster = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
  const homes = host.sessionsRunningOnly
    ? (roster?.agentIds ?? [host.expandedAgentId()]).flatMap((id) => {
        const home = host.runningHomeSession(id);
        return home ? [home] : [];
      })
    : [];
  const catalogRows = host.catalogSessionRows();
  const grouping = host.effectiveSessionsGrouping();
  const catalogStatus = host.sessionData.sessionCatalogRefreshStatus;
  const previous = memo.current?.grouped ?? memo.current;
  const catalogSettled = catalogStatus.hasLoaded || Boolean(catalogStatus.error);
  const previousOther = previous?.sections.find((section) => section.id === "ungrouped");
  const savedOtherCollapse =
    host.collapsedSessionSections.has("ungrouped") &&
    (catalogSettled || !previousOther?.renderHeader || previousOther.labelOnly);
  const reserveOtherHeader =
    grouping !== "none" &&
    (catalogs.length > 0 ||
      (!savedOtherCollapse &&
        (previous?.grouping !== grouping ||
          !previousOther?.visibleRowCount ||
          previousOther.renderHeader) &&
        canCallGatewayMethod(context?.gateway.snapshot, "sessions.catalog.list", "operator.read")));
  const loneOther = reserveOtherHeader && catalogs.length === 0 && catalogSettled;
  const dragged = host.sessionOrganizer.draggingSession;
  const draggingPinToOther = host.sessionOrganizer.draggingPinToOther;
  const showEmptyOther =
    host.sessionData.sessionsResult?.hasMore === true ||
    host.sessionOwnershipVisibility.filters ||
    host.sessionsStatusFilter !== "active" ||
    (dragged !== null && dragged.kind !== "group" && canWriteSidebarGroups(host));
  const route = host.sidebarRouteSelection();
  // The route keeps a row past its section's limit and reveals the path to a child row. When
  // every routed row is already a visible root and the previous route did not change the page
  // window, neither changes the sections, so switching between such rows reuses them; the
  // disclosure owner still records the switch. Leaving a row the route kept past the limit
  // recomputes the window once.
  const routeVisible =
    previous !== undefined &&
    previous.routeShapedWindow !== true &&
    [...route.rows.keys()].every((key) => previous.visibleRows.some((row) => row.key === key));
  if (routeVisible) {
    host.sessionProjection.children.selectRoot(route.highlightedKey);
  }
  return memo.read(
    () => [
      rows,
      routeVisible ? null : route,
      catalogs,
      catalogRows,
      reserveOtherHeader,
      loneOther,
      scopeAgentId,
      roster,
      host.collapsedSessionSections,
      host.sessionsRunningOnly,
      host.sessionsStatusFilter,
      ...homes,
      grouping,
      host.sessionsEmptyGroupsMode,
      host.sessionsNestProjectGroups,
      showEmptyOther,
      draggingPinToOther,
      rosterLimits,
      host.sessionData.visibleSessionLimits,
      host.sidebarEntries,
      host.sessionOwnerFilterId,
      host.sessionData.sessionsResult,
      host.gatewayPinTime,
      context?.gateway.snapshot.phase,
      context?.gateway.snapshot.client,
      host.sidebarLiveActivity,
      host.sessionsShowPreview,
      host.sessionProjection.revision,
    ],
    () => {
      const pinnedKeys = personalSessionPinKeys(host.sidebarEntries);
      const pinTime = host.gatewayPinTime ?? Date.now();
      const sections = roster?.agentIds.map<SidebarSessionSection<SidebarRecentSession>>(
        (agentId) => ({
          id: `agent:${agentId}:recent`,
          rows: [],
        }),
      );
      if (sections) {
        const byId = new Map(sections.map((section) => [section.id, section.rows]));
        const multiAgent: SidebarSessionSection<SidebarRecentSession> = {
          id: "agent:multi",
          rows: [],
        };
        for (const row of rows) {
          if (isListedInPinnedSection(row, pinnedKeys, pinTime)) {
            continue;
          }
          const agentId = host.sessionNavigationAgentId(row);
          const shared = row.participants?.some(
            ({ identity }) =>
              identity.type === "agent" && normalizeAgentId(identity.id) !== agentId,
          );
          (shared ? multiAgent.rows : byId.get(`agent:${agentId}:recent`))?.push(row);
        }
        if (multiAgent.rows.length > 0) {
          sections.push(multiAgent);
        }
      }
      const personalPins =
        pinnedKeys.size &&
        (!host.sessionsRunningOnly ||
          host.sessionsStatusFilter === "active" ||
          host.sessionsStatusFilter === "all")
          ? sidebarPinnedSessionRows(
              host.reconciledSidebarZone(rows),
              context?.sessions.archiveVisibility,
              pinTime,
            )
          : [];
      return host.sessionProjection.project({
        rows,
        route,
        referencedRows: [...homes, ...catalogRows.values(), ...personalPins],
        personalPins,
        runningOnly: host.sessionsRunningOnly,
        sections,
        pinnedKeys,
        pinTime,
        grouping,
        knownGroups: grouping === "category" ? host.knownSessionGroups() : [],
        selfOwnerId: context?.gateway.snapshot.selfUser?.id ?? null,
        sectionOrder: host.knownSectionOrder(),
        catalogIds: catalogs.map((catalog) => catalog.id),
        reserveOtherHeader,
        loneOther,
        collapsedSections: host.collapsedSessionSections,
        emptyGroupsMode: host.sessionsEmptyGroupsMode,
        nestProjectGroups: grouping === "project" && host.sessionsNestProjectGroups,
        showEmptyOther,
        draggingPinToOther,
        ownerFilter: host.sessionOwnerFilterActive
          ? "owner"
          : host.sessionInvolvingMeFilterActive
            ? "involvingMe"
            : null,
        roster: roster ? roster.result : host.sessionData.sessionsResult,
        ownerFilterId: host.sessionOwnerFilterId,
        visibleSessionLimits: roster ? rosterLimits : host.sessionData.visibleSessionLimits,
        sortMode: host.effectiveSessionSortMode(),
        statusFilter: host.sessionsStatusFilter,
        agentId: scopeAgentId,
        connectionIdentity:
          context?.gateway.snapshot.phase === "connected"
            ? (context.gateway.snapshot.client ?? null)
            : null,
        listSource: context?.sessions ?? null,
        listLoaded: (roster ? roster.result : host.sessionData.sessionsResult) !== null,
        subtitle: {
          sidebarLiveActivity: host.sidebarLiveActivity,
          showPreview: host.sessionsShowPreview,
          activity: host.narration?.read(),
        },
      });
    },
  );
}

export function projectSidebarNavigation(
  host: SidebarProjectionHost,
  compareSessions: (a: GatewaySessionRow, b: GatewaySessionRow) => number,
  rowProjection: SidebarSessionRowProjection,
  resolveAgentStatusNote: (row: GatewaySessionRow) => string | undefined,
  filteredRows: SidebarProjectionMemo<GatewaySessionRow[]>,
) {
  const roster = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null;
  const route = host.sidebarNavigationRoute();
  const navigation = buildSidebarSessionNavigationState({
    context: host.sessionDataContext,
    routeSessionKey: route.sessionKey,
    sessionsResult: sidebarNavigationResult(host),
    // A listed current session is its own row; the lineage only stands in for an unlisted one.
    activeSession: route.listed
      ? undefined
      : findActiveSidebarLineageRow(host.sessionData, route.sessionKey),
    sessionsAgentId: host.sessionData.sessionsAgentId,
    showCron: host.sessionsShowCron,
    showSystem: host.sessionsShowSystem,
    statusFilter: host.sessionsStatusFilter,
    compareSessions,
    projectRows: (rows, options) =>
      filteredRows.read(
        () => [
          rows,
          options.currentSessionKey,
          options.agentId,
          options.defaultAgentId,
          options.filterByAgent,
          options.showCron,
          options.showSystem,
          options.archivedFilter,
        ],
        () => filterVisibleSessionRows(rows, options),
      ),
    rowProjection,
    loadingChildSessionKeys: sidebarInitialChildLoading(host.sessionData),
    outboxAttentionCountForSessionKey: (key) =>
      host.storedOutboxes?.attentionCountForSession(key) ?? 0,
    hasSessionDraft: (key) => host.storedOutboxes?.hasSessionDraft(key) ?? false,
    resolveAttention: host.resolveSessionAttention,
    resolveAgentStatusNote,
  });
  if (roster) {
    // The roster lists every row; an unlisted current session keeps the row standing for it,
    // a placeholder or its resolved lineage row.
    const rows = roster.result?.sessions ?? [];
    const current = route.listed
      ? undefined
      : navigation.visibleSessionRows.find(
          (row) => row.key === (navigation.routeOnlyRow?.key ?? route.currentSessionKey),
        );
    navigation.visibleSessionRows =
      current && !rows.some((row) => row.key === current.key) ? [...rows, current] : [...rows];
  }
  return navigation;
}

export function memoizedSidebarCatalogs(
  memo: SidebarProjectionMemo<SidebarSessionCatalog[]>,
  host: SidebarProjectionHost,
  ownerId: string | null,
) {
  return memo.read(
    () => [
      host.sessionDataContext,
      host.sessionDataContext?.sessions.revision,
      host.expandedAgentId(),
      host.resolveSessionAttention,
      host.sessionData.sessionCatalogs,
      host.sessionData.pendingCatalogArchives,
      host.hiddenSessionCatalogIds,
      host.sidebarEntries,
      host.gatewayPinTime,
      host.sessionsStatusFilter,
      ownerId,
      host.sessionInvolvingMeFilterActive,
      host.sessionData.sessionsResult,
      host.sessionData.sessionResultsByAgent,
    ],
    () => projectSidebarSnoozeCatalogs(host, ownerId),
  );
}

/**
 * Inputs of the projected sidebar rows: the navigation inputs plus their own. The route
 * enters them only through the active row and the active lineage root; `stableSelection`
 * says both are members the rows hold whatever the route (including saved system pins the
 * list itself hides), so switching between them keeps the rows.
 */
export function sidebarRowsInputs(
  host: SidebarProjectionHost,
  navigationState: SidebarSessionNavigationState,
  stableSelection: boolean,
) {
  const data = host.sessionData;
  return [
    ...sidebarNavigationInputs(host, data.sessionsResult, stableSelection),
    ...sidebarRouteInputs(host, stableSelection),
    stableSelection ? null : navigationState.visibleSessionRows[0],
    stableSelection ? null : navigationState.visibleSessionRows.at(-1),
    host.gatewayPinTime,
    host.sidebarAgentsMode === "roster" ? host.rosterSessionSource : null,
    host.expandedAgentId(),
    data.loadedChildSessionKeys,
    data.childSessionErrorsByParent,
    data.sessionCatalogs,
    data.pendingCatalogArchives,
    host.hiddenSessionCatalogIds,
    host.sessionOwnerFilterId,
    host.sessionInvolvingMeFilterActive,
    host.sessionDataContext?.gateway.snapshot.selfUser,
  ];
}

function sidebarRouteInputs(host: SidebarProjectionHost, stableSelection: boolean) {
  return stableSelection
    ? [null, null, null]
    : [
        host.sidebarNavigationRoute().currentSessionKey,
        host.sidebarRouteSelection().activeKey,
        host.sessionData.activeSessionLineageRoot,
      ];
}

/**
 * Every global input of the sidebar structural pass (SidebarAgentRowsStructure): scope,
 * filters, grouping, sort, main keys, saved pins, and the session owner's sidebar facts
 * (archive, deletion, prepared work, pull requests, root moves). Rows and the snooze clocks
 * stay out; the structure checks those itself. Child-window state (loaded, failed) is read
 * by isChildSessionVisible during tree passes, so it keys the tree (sidebarTreeInputs).
 */
export function sidebarStructureInputs(
  host: SidebarProjectionHost,
  navigationState: SidebarSessionNavigationState,
  selected: string,
  agentIds: readonly string[] | undefined,
  stableSelection: boolean,
) {
  const data = host.sessionData;
  const context = host.sessionDataContext;
  const sortMode = host.effectiveSessionSortMode();
  const owners =
    sortMode === "people"
      ? (host.rosterSessionSource?.result ?? data.resultForAgent(selected))?.owners
      : undefined;
  return [
    context,
    context?.agents.state.agentsList,
    context?.gateway.snapshot.hello,
    host.sidebarAgentsMode === "roster" && host.rosterSessionSource !== null,
    data.sessionsAgentId,
    selected,
    agentIds?.join("\n"),
    navigationState.selectedAgentId,
    ...sidebarRouteInputs(host, stableSelection),
    host.sessionsStatusFilter,
    host.sessionsShowCron,
    host.sessionsShowSystem,
    host.sessionInvolvingMeFilterActive,
    host.effectiveSessionsGrouping(),
    sortMode,
    host.sessionProjection.createdOrderRevision,
    owners?.map((owner) => `${owner.id}\0${owner.label ?? ""}`).join("\n"),
    host.sidebarEntries,
    context?.sessions.sidebarFactsRevision,
  ];
}

/**
 * Every global input of a sidebar tree node besides the structure and the tree parameters:
 * what row projection and child visibility read outside the row. A change re-projects every
 * row once; a row change re-projects that row and its ancestors.
 */
export function sidebarTreeInputs(host: SidebarProjectionHost) {
  const data = host.sessionData;
  const context = host.sessionDataContext;
  return [
    context?.agentSelection.state.selectedId,
    context?.gateway.snapshot.assistantAgentId,
    context?.gateway.snapshot.selfUser?.id,
    host.storedOutboxes,
    data.loadedChildSessionKeys,
    data.childSessionErrorsByParent,
    i18n.getLocale(),
  ];
}

export function memoizedSidebarHome(
  memo: SidebarProjectionMemo<SidebarHomeSession>,
  host: SidebarProjectionHost,
  row: GatewaySessionRow,
  agentId: string,
  navigationState: SidebarSessionNavigationState,
  result = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource?.result : undefined,
) {
  return memo.read(
    () => [
      row,
      agentId,
      result,
      host.sessionsStatusFilter,
      navigationState,
      host.sidebarEntries,
      host.gatewayPinTime,
      host.sessionOwnerFilterId,
      host.sessionInvolvingMeFilterActive,
      host.sessionDataContext?.gateway.snapshot.selfUser,
      host.sessionData.loadedChildSessionKeys,
      host.sessionData.childSessionErrorsByParent,
    ],
    () =>
      projectSidebarHomeSession({
        host,
        row,
        agentId,
        result,
        navigationState,
        resolveAttention: host.resolveSessionAttention,
      }),
  );
}
