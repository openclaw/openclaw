import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { personalSessionPinKeys } from "../app-navigation.ts";
import { isSessionRouteId, type RouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { i18n } from "../i18n/index.ts";
import type { SidebarOutboxSummary } from "../lib/chat/outbox-store-projection.ts";
import type { SidebarSessionSection, SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { filterVisibleSessionRows } from "../lib/sessions/navigation.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  projectSidebarHomeSession,
  type SidebarHomeSession,
} from "./app-sidebar-agent-session-rows.ts";
import type { SidebarSessionCatalog } from "./app-sidebar-session-catalogs.ts";
import { findActiveSidebarLineageRow } from "./app-sidebar-session-lookup.ts";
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
  readonly sessionsEmptyGroupsMode: SidebarEmptyGroupsMode;
  readonly sessionsNestProjectGroups: boolean;
  readonly sessionsShowCron: boolean;
  readonly sessionsShowSystem: boolean;
  readonly sessionsShowPreview: boolean;
  readonly sidebarEntries: readonly string[];
  readonly sidebarLiveActivity: boolean;
  readonly sidebarNarrationLines: ReadonlyMap<string, string>;
  readonly sidebarObserverDigests: ReadonlyMap<string, SessionObserverDigest>;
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
  effectiveSessionSortMode(): SidebarSessionSortMode;
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  expandedAgentId(): string;
  sessionNavigationAgentId(session: Pick<SidebarRecentSession, "key" | "agentId">): string;
  selectedAgentMainSessionKey(agentId: string): string;
  knownSessionGroups(): string[];
  knownSectionOrder(): string[];
  visibleSessionCatalogs(): SessionDataOwner["sessionCatalogs"];
  reconciledSidebarZone(rows: SidebarRecentSession[]): SidebarPinZone;
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
};

export function sidebarNavigationInputs(
  host: SidebarProjectionHost,
  result: SessionsListResult | null,
  navigation?: SidebarSessionNavigationState,
  stableSelection = false,
) {
  const data = host.sessionData;
  const context = host.sessionDataContext;
  const pending = context?.chatSubmissions?.readCreate();
  return [
    context,
    result,
    Boolean(host.sidebarAgentsMode === "roster" && host.rosterSessionSource),
    data.sessionsAgentId,
    data.sessionResultsByAgent,
    stableSelection ? null : data.activeSessionLineageRoot,
    stableSelection
      ? null
      : navigation
        ? navigation.activeRowKey
        : data.activeSessionLineageSelectedRow,
    data.childSessionRowsByParent,
    sidebarInitialChildLoading(data),
    stableSelection ? null : navigation ? navigation.routeSessionKey : host.getRouteSessionKey(),
    pending?.creation,
    pending?.creation.admitted,
    navigation ? navigation.selectedAgentId : context?.gateway.snapshot.sessionKey,
    isSessionRouteId(host.activeRouteId),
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
  const catalogRows = host.catalogSessionRows();
  const dragged = host.sessionOrganizer.draggingSession;
  const draggingPinToOther = host.sessionOrganizer.draggingPinToOther;
  const showEmptyOther =
    host.sessionData.sessionsResult?.hasMore === true ||
    host.sessionOwnershipVisibility.filters ||
    host.sessionsStatusFilter !== "active" ||
    (dragged !== null && dragged.kind !== "group" && canWriteSidebarGroups(host));
  return memo.read(
    () => [
      rows,
      isSessionRouteId(host.activeRouteId) ? host.getRouteSessionKey() : null,
      catalogs,
      catalogRows,
      scopeAgentId,
      roster,
      host.collapsedSessionSections,
      host.effectiveSessionsGrouping(),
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
      host.sidebarNarrationLines,
      host.sidebarObserverDigests,
      host.sessionProjection.revision,
    ],
    () => {
      const grouping = host.effectiveSessionsGrouping();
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
      const personalPins = pinnedKeys.size
        ? sidebarPinnedSessionRows(
            host.reconciledSidebarZone(rows),
            context?.sessions.archiveVisibility,
            pinTime,
          )
        : [];
      return host.sessionProjection.project({
        rows,
        selectedSessionKey: isSessionRouteId(host.activeRouteId) ? host.getRouteSessionKey() : null,
        referencedRows: [...catalogRows.values(), ...personalPins],
        personalPins,
        sections,
        pinnedKeys,
        pinTime,
        grouping,
        knownGroups: grouping === "category" ? host.knownSessionGroups() : [],
        selfOwnerId: context?.gateway.snapshot.selfUser?.id ?? null,
        sectionOrder: host.knownSectionOrder(),
        catalogIds: catalogs.map((catalog) => catalog.id),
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
          narrationLines: host.sidebarNarrationLines,
          observerDigests: host.sidebarObserverDigests,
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
  const routeSessionKey = host.getRouteSessionKey();
  const context = host.sessionDataContext;
  const pending = context?.chatSubmissions?.readCreate();
  const creating =
    pending?.creation.admitted === false && pending.creation.sessionKey === routeSessionKey;
  const admittedKey = creating ? (context?.gateway.snapshot.sessionKey ?? "") : routeSessionKey;
  const navigation = buildSidebarSessionNavigationState({
    context: host.sessionDataContext,
    routeSessionKey: admittedKey,
    sessionsResult: roster?.result ?? host.sessionData.sessionsResult,
    activeSession: findActiveSidebarLineageRow(host.sessionData, admittedKey),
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
    highlightCurrentSession: isSessionRouteId(host.activeRouteId) && !creating,
    rowProjection,
    loadingChildSessionKeys: sidebarInitialChildLoading(host.sessionData),
    outboxAttentionCountForSessionKey: (key) =>
      host.storedOutboxes?.attentionCountForSession(key) ?? 0,
    hasSessionDraft: (key) => host.storedOutboxes?.hasSessionDraft(key) ?? false,
    resolveAttention: host.resolveSessionAttention,
    resolveAgentStatusNote,
  });
  if (roster) {
    const rows = roster.result?.sessions ?? [];
    const current = navigation.visibleSessionRows.find(
      (row) => row.key === navigation.activeRowKey,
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

export function sidebarRowsInputs(
  host: SidebarProjectionHost,
  navigationState: SidebarSessionNavigationState,
  stableSelection = false,
) {
  const data = host.sessionData;
  return [
    ...sidebarNavigationInputs(host, data.sessionsResult, navigationState, stableSelection),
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
    stableSelection ? null : navigationState.visibleSessionRows[0],
    stableSelection ? null : navigationState.visibleSessionRows.at(-1),
  ];
}

/**
 * Every global input of the sidebar structural pass (SidebarAgentRowsStructure): scope,
 * filters, grouping, sort, main keys and saved pins. Rows, their archive and deletion state
 * and the Gateway pin clock stay out; the structure rechecks those per row. Child-window state (loaded, failed) is
 * read live by isChildSessionVisible on every tree pass, so it stays out too.
 */
export function sidebarStructureInputs(
  host: SidebarProjectionHost,
  navigationState: SidebarSessionNavigationState,
  selected: string,
  agentIds: readonly string[] | undefined,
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
    navigationState.routeSessionKey,
    navigationState.activeRowKey,
    host.sessionsStatusFilter,
    host.sessionsShowCron,
    host.sessionsShowSystem,
    host.sessionInvolvingMeFilterActive,
    host.effectiveSessionsGrouping(),
    sortMode,
    host.sessionProjection.createdOrderRevision,
    owners?.map((owner) => `${owner.id}\0${owner.label ?? ""}`).join("\n"),
    host.sidebarEntries,
  ];
}

export function memoizedSidebarHome(
  memo: SidebarProjectionMemo<SidebarHomeSession>,
  host: SidebarProjectionHost,
  row: GatewaySessionRow,
  agentId: string,
  navigationState: SidebarSessionNavigationState,
) {
  const result = host.sidebarAgentsMode === "roster" ? host.rosterSessionSource?.result : undefined;
  return memo.read(
    () => [
      row,
      agentId,
      result,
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
