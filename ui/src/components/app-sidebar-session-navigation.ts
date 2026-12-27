import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isSystemCreatedSessionRow } from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { DEFAULT_SETTINGS_ROUTE, serializeSidebarEntry } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { createQuestionPromptState } from "../app/question-prompt.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { usesGatewayTimedSessionPins } from "../lib/gateway-methods.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import {
  collectKnownSessionGroups,
  groupSidebarSessionRows,
  type SidebarSessionsGrouping,
} from "../lib/sessions/grouping.ts";
import { runSessionNavigationIntent } from "../lib/sessions/navigation-handoff.ts";
import {
  sessionMatchesVisibleSessionScope,
  type resolveSessionNavigationRoute,
} from "../lib/sessions/navigation.ts";
import {
  SESSION_NAVIGATION_KEY_PARAM,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../lib/sessions/route-navigation.ts";
import {
  normalizeAgentId,
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  resolveUiDefaultAgentId,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";
import {
  projectSidebarAgentSessionRows,
  SidebarAgentRowsStructure,
  sidebarSessionVisibilityOptions,
  type SidebarHomeSession,
  type SidebarReferenceMemos,
} from "./app-sidebar-agent-session-rows.ts";
import { AppSidebarBase } from "./app-sidebar-base.ts";
import { resolveSidebarDisplayAgent } from "./app-sidebar-display-agent.ts";
import {
  personalSidebarZone,
  savedSessionReferences,
  createSidebarPinnedSessions,
  personalSidebarOwnerProjection,
  personalSidebarOwnerFilterId,
  projectUnpinnedSessionRows,
  sidebarVisibleRowsInOrder,
} from "./app-sidebar-personal-navigation.ts";
import { sidebarPresenceScope } from "./app-sidebar-presence.ts";
import {
  sidebarRouteBelow,
  markSidebarRoute,
  type SidebarRouteRowFlags,
  type SidebarRouteSelection,
} from "./app-sidebar-route-selection.ts";
import type { SidebarCatalogRuntime } from "./app-sidebar-session-catalog-row.ts";
import {
  adoptedCatalogSessionKeys,
  type SidebarSessionCatalog,
} from "./app-sidebar-session-catalogs.ts";
import { findSidebarHovercardRow } from "./app-sidebar-session-lookup.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import {
  createSidebarSessionRowsComparator,
  createSidebarSessionSelection,
  handleSidebarSessionRowClick,
  distinctSidebarSessionRows,
  collectKnownSidebarSessionCatalogIds,
  findProjectedSidebarSession,
  findSidebarSessionInTree,
  projectSidebarVisibleMainSession,
  resolveSidebarMainSessionKey,
  regroupCachedSection,
  restoreSnapshotNavigation,
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import type { SessionPullRequestIndicators } from "./app-sidebar-session-pr-indicators.ts";
import {
  SidebarSessionProjection,
  type SidebarVisibleSections,
} from "./app-sidebar-session-projection.ts";
import {
  visibleSidebarSessionCatalogs,
  sidebarSessionSnoozeWakeRows,
} from "./app-sidebar-session-snooze-visibility.ts";
import { SidebarSessionTree } from "./app-sidebar-session-tree.ts";
import {
  isSidebarSectionCollapsed,
  loadStoredHiddenSessionCatalogIds,
  loadStoredSidebarProjectGroups,
  loadStoredSidebarSessionSortMode,
  loadStoredSidebarSessionStatusFilter,
  loadStoredSidebarSessionsGrouping,
  loadStoredSidebarSessionsShowCron,
  loadStoredSidebarSessionsShowPreview,
  loadStoredSidebarSessionsShowSystem,
  resolveSidebarSessionSortMode,
  sidebarSessionPagination,
  storeSidebarProjectGroups,
  storeSidebarSessionSortMode,
  visibleSectionRows,
  type SidebarEmptyGroupsMode,
  type SidebarRecentSession,
  type SidebarSessionSortMode,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionAttention } from "./session-attention.ts";
import { SessionDataOwner } from "./session-data.ts";
import type { SessionOrganizer } from "./session-organizer.ts";
import { SessionOwnerFilter } from "./session-owner-filter.ts";
import type { createSidebarScroll } from "./sidebar-context-controller.ts";
import { SidebarEmptyGroupsPreference } from "./sidebar-empty-groups.ts";
import type { SidebarMenus } from "./sidebar-menus.tsx";
import { SidebarProjectionMemo, SidebarSessionRowProjection } from "./sidebar-projection-cache.ts";
import {
  memoizedSidebarCatalogs,
  memoizedSidebarHome,
  memoizedSidebarSections,
  projectSidebarNavigation,
  readSidebarNavigationRoute,
  readSidebarRouteOpensDraft,
  readSidebarRouteSelection,
  sidebarNavigationInputs,
  sidebarRowsInputs,
  sidebarStructureInputs,
  sidebarTreeInputs,
  sidebarWindowScope,
  type SidebarNavigationRoute,
  type SidebarProjectionHost,
} from "./sidebar-projection-memo.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";
import { mountedViewerSessionKeys } from "./solid/viewer-facepile.tsx";

const EMPTY_CATALOG_ROWS: ReadonlyMap<string, SidebarRecentSession> = new Map();

export abstract class AppSidebarSessionNavigationElement extends AppSidebarBase {
  readonly personCardTriggers = new WeakMap<HTMLElement, HTMLElement>();
  readonly presencePeople = new Map<string, HTMLElement>();

  mountedPresence() {
    return {
      sessionKeys: mountedViewerSessionKeys(this.hostElement),
      activityProfileIds: new Set(
        [...this.presencePeople.values()]
          .filter((element) => this.hostElement.contains(element))
          .map((element) => element.dataset.personCardKey?.slice("profile:".length) ?? ""),
      ),
    };
  }

  abstract shouldPublishSessionData(): boolean;

  private admittedRoster:
    | {
        context: ApplicationContext;
        visibleIds: readonly string[];
        collapsedAgentIds: ReadonlySet<string>;
      }
    | undefined;
  private readonly rosterSourceMemo = new SidebarProjectionMemo<
    NonNullable<SidebarProjectionHost["rosterSessionSource"]>
  >();

  get rosterSessionSource() {
    const context = this.context;
    const roster = this.sessionData.rosterSnapshot;
    if (this.sidebarAgentsMode !== "roster" || !roster) {
      return null;
    }
    const { result: acceptedResult, agentIds, involvingMe } = roster;
    const result = involvingMe === this.sessionInvolvingMeFilterActive ? acceptedResult : null;
    if (this.admittedRoster?.context !== context) {
      this.admittedRoster = undefined;
    }
    if (this.navigationVisible && this.navigationView === "sessions" && !this.contextualSidebar) {
      // Live IDs are stable across activity updates. Restored cards can change independently.
      const lastIds = this.admittedRoster?.visibleIds;
      const cards = this.sidebarSnapshot?.cards;
      const changed = cards
        ? lastIds?.length !== cards.length || cards.some((card, i) => card.id !== lastIds[i])
        : lastIds !== agentIds;
      if (changed) {
        const visibleIds = cards?.map((card) => card.id) ?? agentIds;
        const next = new Set(visibleIds);
        const previous = this.admittedRoster?.collapsedAgentIds;
        // Reorders preserve membership. Count distinct IDs so duplicates cannot hide a removal.
        const collapsedAgentIds =
          previous?.size === next.size && visibleIds.every((id) => previous.has(id))
            ? previous
            : next;
        this.admittedRoster = { context, visibleIds, collapsedAgentIds };
      }
    }
    const collapsedAgentIds = this.admittedRoster?.collapsedAgentIds;
    if (!collapsedAgentIds) {
      return null;
    }
    return this.rosterSourceMemo.read(
      () => [context, result, collapsedAgentIds, agentIds],
      () => ({ result, agentIds, collapsedAgentIds }),
    );
  }

  protected rosterVisibleSessionLimits = new Map<string, number>();

  sessionSortMode: SidebarSessionSortMode = loadStoredSidebarSessionSortMode();

  readonly pinnedSessions = createSidebarPinnedSessions(this);
  readonly sessionProjection = new SidebarSessionProjection();
  private readonly navigationMemo = new SidebarProjectionMemo<SidebarSessionNavigationState>();
  private readonly navigationRowsMemo = new SidebarProjectionMemo<GatewaySessionRow[]>();
  private readonly rowsMemo = new SidebarProjectionMemo<SidebarRecentSession[]>();
  private readonly rowsStructure = new SidebarAgentRowsStructure();
  private memberEligibility = { revision: -1, byKey: new Map<string, boolean>() };
  private readonly navigationRouteMemos = {
    resolved: new SidebarProjectionMemo<ReturnType<typeof resolveSessionNavigationRoute>>(),
    route: new SidebarProjectionMemo<SidebarNavigationRoute>(),
  };
  private readonly routeSelectionMemo = new SidebarProjectionMemo<SidebarRouteSelection>();
  private rowSelection = { eligible: new Set<string>(), reusable: false };
  private referenceMemos: SidebarReferenceMemos = new Map();
  private readonly catalogsMemo = new SidebarProjectionMemo<SidebarSessionCatalog[]>();
  private readonly catalogRowsMemo = new SidebarProjectionMemo<
    ReadonlyMap<string, SidebarRecentSession>
  >();
  private readonly sectionsMemo = new SidebarProjectionMemo<SidebarVisibleSections>();
  private readonly homeMemos = new Map<string, SidebarProjectionMemo<SidebarHomeSession>>();
  readonly sessionOwnerFilter = new SessionOwnerFilter(
    () => this.context.gateway,
    () => {
      this.pinnedSessions.synchronize();
      this.invalidate();
    },
  );
  readonly sessionData = new SessionDataOwner(this, () => this.invalidate());

  samePresence(previous: PresencePayload | undefined, next: PresencePayload | undefined): boolean {
    return this.sessionProjection.samePresence(previous, next, sidebarPresenceScope(this));
  }

  refreshPresencePresentation(): void {
    this.sessionProjection.refreshPresencePresentation(this, sidebarPresenceScope(this));
  }

  sessionPullRequests!: SessionPullRequestIndicators;

  readSessionPullRequestRows(): readonly SidebarRecentSession[] {
    return distinctSidebarSessionRows([
      ...this.visibleSessionRowsInOrder(),
      ...this.catalogSessionRows().values(),
      ...(this.rosterSessionSource?.agentIds.flatMap((agentId) => {
        const home = this.visibleHomeSession(agentId);
        return home ? [home] : [];
      }) ?? []),
    ]);
  }

  private readonly readSidebarSessionSortOptions = () => ({
    sortMode: this.effectiveSessionSortMode(),
    owners: this.selectedAgentSessionResult()?.owners,
    createdOrder: this.sessionProjection.createdOrder,
  });

  sessionPeopleSortAvailable(): boolean {
    const owners = this.selectedAgentSessionResult()?.owners;
    return !owners || owners.length >= 2;
  }

  effectiveSessionSortMode(): SidebarSessionSortMode {
    return resolveSidebarSessionSortMode(this.sessionSortMode, this.sessionPeopleSortAvailable());
  }

  effectiveSessionsGrouping(): SidebarSessionsGrouping {
    return this.sidebarAgentsMode === "roster" ? "none" : this.sessionsGrouping;
  }

  setSessionSortMode(mode: SidebarSessionSortMode) {
    this.sessionSortMode = storeSidebarSessionSortMode(mode, this.sessionPeopleSortAvailable());
    this.invalidate();
  }

  sidebarSessionOwnerFilter() {
    return { ownerId: this.sessionOwnerFilterId, involvingMe: this.sessionInvolvingMeFilterActive };
  }

  get sessionOwnerFilterId(): string | null {
    return personalSidebarOwnerFilterId(this);
  }

  protected ownerOptions: readonly SessionOwnerOption[] = [];

  get sessionOwnerOptions(): readonly SessionOwnerOption[] {
    this.selectedAgentSessionRows(this.getSessionNavigationState());
    return this.ownerOptions;
  }
  protected activeSessionOwnerId: string | null = null;
  get sessionOwnerFilterActive() {
    return this.sessionOwnerFilterId !== null;
  }
  sessionOwnershipVisibility = { filters: false, avatars: false };

  scroll?: ReturnType<typeof createSidebarScroll>;
  private readonly sessionSelection = createSidebarSessionSelection(
    () => {
      const rows = this.visibleSessionRowsInOrder();
      return this.scroll?.pointerHold()?.display?.(rows) ?? rows;
    },
    () => this.invalidate(),
    () => this.sidebarRouteSelection(),
  );
  get selectedSessionKeys(): ReadonlySet<string> {
    return this.sessionSelection.selectedKeys;
  }
  readonly clearSessionSelection = this.sessionSelection.clear;
  sessionsGrouping: SidebarSessionsGrouping = loadStoredSidebarSessionsGrouping();
  sessionsNestProjectGroups = loadStoredSidebarProjectGroups();

  setSessionsNestProjectGroups(enabled: boolean): void {
    this.sessionsNestProjectGroups = enabled;
    storeSidebarProjectGroups(enabled);
    this.invalidate();
  }

  sessionsShowCron: boolean = loadStoredSidebarSessionsShowCron();
  sessionsShowPreview: boolean = loadStoredSidebarSessionsShowPreview();
  sessionsShowSystem: boolean = loadStoredSidebarSessionsShowSystem();
  private readonly emptyGroups = new SidebarEmptyGroupsPreference(() => this.context);

  get sessionsEmptyGroupsMode(): SidebarEmptyGroupsMode {
    return this.emptyGroups.mode;
  }

  setSessionsEmptyGroupsMode(mode: SidebarEmptyGroupsMode): void {
    this.emptyGroups.set(mode);
    this.invalidate();
  }
  sessionsStatusFilter: SidebarSessionStatusFilter = loadStoredSidebarSessionStatusFilter();
  hiddenSessionCatalogIds: ReadonlySet<string> = loadStoredHiddenSessionCatalogIds();

  visibleSessionCatalogs = () => visibleSidebarSessionCatalogs(this);

  protected catalogRenderer?: SidebarCatalogRuntime;

  catalogSessionRows = (): ReadonlyMap<string, SidebarRecentSession> =>
    this.catalogRenderer?.memoizedSidebarCatalogRows(
      this.catalogRowsMemo,
      this,
      this.sidebarSessionCatalogs(),
    ) ?? EMPTY_CATALOG_ROWS;

  protected sidebarSessionCatalogs = () => {
    this.selectedAgentSessionRows(this.getSessionNavigationState());
    return memoizedSidebarCatalogs(this.catalogsMemo, this, this.activeSessionOwnerId);
  };

  sessionCatalogIdsWithoutVisibleRows = (): string[] => {
    const visibleIds = new Set(this.sidebarSessionCatalogs().map((catalog) => catalog.id));
    return this.visibleSessionCatalogs()
      .filter((catalog) => !visibleIds.has(catalog.id))
      .map((catalog) => catalog.id);
  };

  private readonly rowProjection = new SidebarSessionRowProjection();
  private readonly sessionTree = new SidebarSessionTree();
  readonly attentionQuestions = createQuestionPromptState(() => {});
  declare attention: SessionAttention;

  declare readonly sessionOrganizer: SessionOrganizer;
  declare readonly sidebarMenus: SidebarMenus;
  abstract get narration(): SidebarNarration | null;

  get sessionDataContext() {
    return this.context;
  }

  get collapsedSessionSections(): ReadonlySet<string> {
    return this.sessionOrganizer.collapsedSessionSections;
  }

  dismissTransientMenus(): boolean {
    return this.sidebarMenus.dismissTransientMenus();
  }

  promoteCreatedSession(sessionKey: string) {
    if (this.sessionProjection.promoteCreatedSession(sessionKey)) {
      this.invalidate();
    }
  }

  protected override willUpdate() {
    if (this.sidebarAgentsMode !== "roster") {
      this.admittedRoster = undefined;
    }
    if (this.emptyGroups.reconcile() && this.sidebarMenus.sessionSortMenuPosition) {
      void this.updateComplete.then(
        (committed) => committed && this.sidebarMenus.closePositionedMenu("sessionSort"),
      );
    }
    super.willUpdate();
  }

  override disconnectedCallback() {
    queueMicrotask(() => {
      if (!this.isConnected) {
        this.pinnedSessions.dispose();
      }
    });
    this.sessionProjection.invalidate();
    this.homeMemos.clear();
    super.disconnectedCallback();
  }

  override updated() {
    super.updated();
    if (this.sessionSortMode === "people" && !this.sessionPeopleSortAvailable()) {
      this.setSessionSortMode("created");
    }
  }

  childSessionParents(moved?: Set<string>): Set<string> {
    return this.sessionProjection.childSessionParents(
      [...this.visibleSessionRowsInOrder(), ...this.catalogSessionRows().values()],
      this,
      moved,
    );
  }

  protected applySessionOwnerFilter(
    projected: SidebarRecentSession[],
    ownerFacet: SessionsListResult["owners"],
  ): SidebarRecentSession[] {
    const result = personalSidebarOwnerProjection(this, projected, ownerFacet);
    const agentId = this.sidebarAgentsMode === "roster" ? "*" : this.expandedAgentId();
    this.sessionOwnerFilter.observeOwnerFacet(agentId, ownerFacet);
    this.ownerOptions = result.ownerOptions;
    this.sessionOwnershipVisibility = result.ownershipVisibility;
    this.activeSessionOwnerId = result.activeOwnerId;
    const pendingKey = this.pendingSessionCreate()?.creation.sessionKey;
    return pendingKey ? result.rows.filter((row) => row.key !== pendingKey) : result.rows;
  }

  getSessionNavigationState(): SidebarSessionNavigationState {
    const data = this.sessionData;
    const currentResult = this.rosterSessionSource?.result ?? data.sessionsResult;
    return this.navigationMemo.read(
      () => sidebarNavigationInputs(this, currentResult),
      () => {
        this.sessionProjection.observeRows([
          ...(currentResult ? [currentResult] : []),
          ...Object.values(data.sessionResultsByAgent),
        ]);
        return projectSidebarNavigation(
          this,
          createSidebarSessionRowsComparator(this.readSidebarSessionSortOptions),
          this.rowProjection,
          (row) => this.attention.resolveSessionAgentStatus(row)?.note,
          this.navigationRowsMemo,
        );
      },
    );
  }

  /**
   * Reactive route flags by row key for row renders; the sidebar component owns the
   * projection. Non-reactive readers use sidebarRouteSelection().
   */
  routeFlags: Readonly<Record<string, SidebarRouteRowFlags | undefined>> = {};

  sidebarNavigationRoute(): SidebarNavigationRoute {
    return readSidebarNavigationRoute(this, this.navigationRouteMemos);
  }

  /** Which rows the route marks; rows read it at render time, never from their projection. */
  sidebarRouteSelection(): SidebarRouteSelection {
    if (this.sidebarSnapshot) {
      // A saved sidebar marks the route's own row, without lookups or highlight rules.
      const key = this.getRouteSessionKey() || null;
      return this.routeSelectionMemo.read(
        () => [key],
        () => markSidebarRoute(key, key),
      );
    }
    return readSidebarRouteSelection(this, this.routeSelectionMemo);
  }

  /** Whether a row with a draft is the open conversation, so it hides its draft dot. */
  routeOpensDraft(row: Pick<SidebarRecentSession, "key" | "agentId">): boolean {
    return readSidebarRouteOpensDraft(this, row);
  }

  selectedAgentIdForSessions = (): string => this.getSessionNavigationState().selectedAgentId;

  sessionNavigationAgentId(session: Pick<SidebarRecentSession, "key" | "agentId">): string {
    return resolveUiSessionRowAgentId(
      session,
      resolveUiDefaultAgentId({
        agentsList: this.context.agents.state.agentsList,
        hello: this.context.gateway.snapshot.hello,
      }),
    );
  }

  sidebarSessionHref(session: SidebarRecentSession): string {
    return sessionNavigationTarget({
      face: resolveSessionPreferredFace(session),
      sessionKey: session.key,
      fallbackAgentId: this.sessionNavigationAgentId(session),
      basePath: this.context.basePath,
      row: session,
      mainKey: this.sessionMainKey(),
      preferenceDerivedFace: true,
    }).href;
  }

  sidebarSessionStatusFilter(): SidebarSessionStatusFilter {
    return this.sessionsStatusFilter;
  }

  readonly selectSession = (
    sessionKey: string,
    mainAgentId?: string,
    resolvedRow?: SidebarRecentSession,
  ) => {
    const row = resolvedRow ?? this.findSidebarSessionByKey(sessionKey);
    const mainChat = mainAgentId !== undefined && this.sidebarAgentsMode === "roster";
    const face = mainChat ? "chat" : resolveSessionPreferredFace(row);
    const agentId = mainAgentId ?? this.sessionNavigationAgentId(row ?? { key: sessionKey });
    const target = sessionNavigationTarget({
      face,
      sessionKey,
      fallbackAgentId: agentId,
      basePath: this.basePath,
      row,
      mainKey: this.sessionMainKey(),
      preferenceDerivedFace: !mainChat,
      navigationKey: sessionKey,
    });
    runSessionNavigationIntent(this, {
      agentId,
      commit: () => {
        if (this.sidebarAgentsMode === "roster") {
          this.expandAgent(agentId);
        }
        this.prepareSessionNavigation(sessionKey, target.options.pathname);
        this.onNavigate?.(face, target.options);
        if (!new URLSearchParams(target.options.search ?? "").has(SESSION_NAVIGATION_KEY_PARAM)) {
          this.setApplicationSession(sessionKey, agentId);
        }
        return true;
      },
      face,
      sessionKey,
    });
  };

  zonedVisibleSections(rows: SidebarRecentSession[]): SidebarVisibleSections {
    if (this.sidebarSnapshot) {
      return this.readSnapshotNavigation(this.sidebarSnapshot);
    }
    return memoizedSidebarSections(
      this.sectionsMemo,
      this,
      rows,
      this.sidebarSessionCatalogs(),
      this.rosterVisibleSessionLimits,
    );
  }

  private readonly snapshotNavigation = new SidebarProjectionMemo<
    ReturnType<typeof restoreSnapshotNavigation>
  >();
  private readonly snapshotPage = new SidebarProjectionMemo<
    ReturnType<typeof restoreSnapshotNavigation> & { routeHidRow: boolean }
  >();
  /** Redraws the cached page for a chat not on screen, or once after one that hid a row. */
  private snapshotRoute: SidebarRouteSelection | null = null;
  /** The chat last open beside the cached list. */
  protected lastSnapshotRoute: SidebarRouteSelection | null = null;

  private restoredSnapshot(model: SidebarSnapshotModel) {
    return this.snapshotNavigation.read(
      () => [model],
      () => restoreSnapshotNavigation(model),
    );
  }

  private readSnapshotNavigation(model: SidebarSnapshotModel) {
    const saved = this.restoredSnapshot(model);
    const scope = sidebarWindowScope(this);
    const { grouping, collapsedSections } = scope;
    const limits =
      model.mode === "roster"
        ? this.rosterVisibleSessionLimits
        : this.sessionData.visibleSessionLimits;
    const nested = this.sessionsNestProjectGroups;
    // The route is empty while a chat switch loads; until it settles, the rows stay as they are.
    const current = this.sidebarRouteSelection();
    const route = current.activeKey === null ? (this.lastSnapshotRoute ?? current) : current;
    this.lastSnapshotRoute = route;
    const isRouted = (row: SidebarRecentSession) =>
      row.key === route.activeKey || sidebarRouteBelow(row, route);
    if (
      !this.snapshotRoute?.activeKey ||
      this.snapshotPage.current?.routeHidRow ||
      !this.snapshotPage.current?.sections.some(({ rows }) => rows.some(isRouted))
    ) {
      this.snapshotRoute = route;
    }
    return this.snapshotPage.read(
      () => [
        saved,
        limits,
        nested,
        this.snapshotRoute,
        ...Object.values(scope),
        this.sessionProjection.revision,
      ],
      () => {
        const regrouped = model.mode === "chip" && model.grouping !== grouping;
        const { sections, routeHidRow } = this.sessionProjection.pageCachedSections(
          regrouped
            ? saved.sections.map((it) => regroupCachedSection(it, grouping))
            : saved.sections,
          scope,
          route,
          (section) => {
            const limit = limits.get(sidebarSessionPagination(grouping, section.id).key);
            // Older snapshots can hold a Coding section, which has no paging controls.
            const asSaved =
              section.id === "work" ||
              isSidebarSectionCollapsed(section, collapsedSections) ||
              (section.visibleRowCount > 0 && limit === undefined && !regrouped);
            return asSaved ? null : (limit ?? section.visibleLimit);
          },
        );
        const visibleRows = sections.flatMap((section) =>
          isSidebarSectionCollapsed(section, collapsedSections)
            ? []
            : visibleSectionRows(section, collapsedSections, nested),
        );
        return { ...saved, sections, visibleRows, routeHidRow };
      },
    );
  }

  /**
   * The rendered zone. The sidebar replaces this with one memo per publication, so the
   * rail, page menus and pinned section share a build and skip it when nothing changed.
   */
  sidebarZone: () => ReturnType<AppSidebarSessionNavigationElement["reconciledSidebarZone"]> = () =>
    this.reconciledSidebarZone();

  reconciledSidebarZone(rows?: SidebarRecentSession[], keys?: ReadonlySet<string>) {
    if (this.sidebarSnapshot) {
      return this.readSnapshotNavigation(this.sidebarSnapshot).zone;
    }
    const liveRows = rows ?? this.selectedAgentSessionRows(this.getSessionNavigationState());
    return personalSidebarZone(
      this,
      liveRows,
      this.sidebarAgentsMode === "roster" && this.sessionInvolvingMeFilterActive
        ? (this.rosterSessionSource?.result ?? null)
        : undefined,
      this.referenceMemos,
      keys,
    );
  }

  pruneSidebarSessionEntry(key: string) {
    const serialized = serializeSidebarEntry({ type: "session", key });
    if (!this.sidebarEntries.includes(serialized)) {
      return;
    }
    this.onUpdateSidebarEntries?.(this.sidebarEntries.filter((entry) => entry !== serialized));
  }

  // Selection refreshes owner options and snooze wakeups even outside the sessions view.
  sessionPinZone(rows = this.selectedAgentSessionRows(this.getSessionNavigationState())) {
    const keys = this.sidebarSnapshot ? undefined : savedSessionReferences(this.sidebarEntries);
    return keys?.size === 0 ? undefined : this.reconciledSidebarZone(rows, keys);
  }

  visibleSessionRowsInOrder = (): SidebarRecentSession[] => {
    const rows = this.selectedAgentSessionRows(this.getSessionNavigationState());
    const { visibleRows } = this.zonedVisibleSections(rows);
    const zone = this.sessionPinZone(rows);
    return zone ? sidebarVisibleRowsInOrder(zone, visibleRows, this) : visibleRows.slice();
  };

  protected visibleSessionTreeInOrder(): SidebarRecentSession[] {
    return this.sessionProjection.visibleTree(this.visibleSessionRowsInOrder(), this);
  }

  handleSessionRowClick(event: MouseEvent, session: SidebarRecentSession) {
    handleSidebarSessionRowClick(event, session, this.sessionSelection, (key) =>
      this.selectSession(key, undefined, session),
    );
  }

  protected readonly expandAgent = (agentId: string) => {
    const context = this.context;
    const nextAgentId = normalizeAgentId(agentId);
    if (nextAgentId === normalizeAgentId(this.expandedAgentId())) {
      if (this.sidebarAgentsMode !== "roster") {
        context.agentSelection.setScope(nextAgentId);
      }
      return;
    }
    this.clearSessionSelection();
    if (this.sidebarAgentsMode !== "roster") {
      this.sessionProjection.resetMembership();
      this.sessionData.visibleSessionLimits = new Map();
    }
    context.agentSelection.set(nextAgentId);
  };

  expandedAgentId(): string {
    const selected = normalizeOptionalString(this.context.agentSelection.state.selectedId);
    return normalizeAgentId(selected || this.getSessionNavigationState().selectedAgentId);
  }

  activeChipAgent() {
    return resolveSidebarDisplayAgent({
      activeId: this.expandedAgentId(),
      roster: this.context.agents.state.agentsList?.agents ?? [],
      identities: this.context.agentIdentity.entries(),
      pending: this.context.agents.state.pendingAgent,
      creation: this.context.chatSubmissions.readCreate(),
      sessionKey: this.getRouteSessionKey(),
      chipMode: this.sidebarAgentsMode === "chip",
    });
  }

  switchChipAgent(
    agentId: string,
    resolveKey: typeof import("./sidebar-agent-menu-session-key.ts").resolveAgentMenuSessionKey,
  ) {
    this.sidebarMenus.closeAgentMenu();
    this.expandAgent(agentId);
    if (this.activeRouteId !== "skills") {
      if (this.connected || this.context.gateway.snapshot.hello) {
        this.selectSession(
          resolveKey({
            agentId,
            result: this.selectedAgentSessionResult(agentId),
            context: this.context,
            mainKey: this.sessionMainKey(),
          }),
        );
      } else {
        this.onNavigate?.(DEFAULT_SETTINGS_ROUTE);
      }
    }
  }

  knownSessionGroups(): string[] {
    return collectKnownSessionGroups(
      this.sessionData.sessionsResult ? this.context.sessions.state.groups : [],
      this.sessionData.sessionsResult?.sessions ?? [],
    );
  }

  readonly knownSectionOrder = () => {
    if (!this.sessionData.sessionsResult) {
      return [];
    }
    const sessions = this.context.sessions;
    return [...(sessions.pendingSectionOrder ?? sessions.state.sectionOrder ?? [])];
  };

  knownSessionCatalogIds(): string[] {
    return collectKnownSidebarSessionCatalogIds({
      loadedCatalogIds: this.sessionData.sessionCatalogs.map((catalog) => catalog.id),
      hasLoaded: this.sessionData.sessionCatalogRefreshStatus.hasLoaded,
      sectionOrder: this.knownSectionOrder(),
    });
  }

  findSidebarSessionByKey(
    sessionKey: string,
    navigationState = this.getSessionNavigationState(),
  ): SidebarRecentSession | undefined {
    return findProjectedSidebarSession({
      sessionKey,
      navigationState,
      sessionResultsByAgent: this.sessionData.sessionResultsByAgent,
    });
  }

  findSidebarMenuSessionByKey(sessionKey: string): SidebarRecentSession | undefined {
    return (
      findSidebarSessionInTree(
        this.selectedAgentSessionRows(this.getSessionNavigationState()),
        (row) => row.key === sessionKey,
      ) ?? this.findSidebarSessionByKey(sessionKey)
    );
  }

  isUngroupedPromotion(session: SidebarRecentSession): boolean {
    return (
      !isSubagentSessionKey(session.key) &&
      groupSidebarSessionRows([session], { grouping: this.effectiveSessionsGrouping() }).some(
        (section) => section.id === "ungrouped" && section.rows.length > 0,
      )
    );
  }

  findSidebarHovercardRowByKey(sessionKey: string) {
    return findSidebarHovercardRow(
      this,
      sessionKey,
      this.selectedAgentSessionRows(this.getSessionNavigationState()),
    );
  }

  selectedAgentSessionRows(navigationState: SidebarSessionNavigationState): SidebarRecentSession[] {
    if (this.sidebarSnapshot) {
      // Every saved row, also in closed groups; zonedVisibleSections has the ones on screen.
      return this.restoredSnapshot(this.sidebarSnapshot).visibleRows;
    }
    // Rows hold for a route whose current row is a member, one loading its destination (from
    // a listed session), or one with no current session at all.
    const routeHeld = (activeKey: string | null, eligible: ReadonlySet<string>) => {
      const route = this.sidebarNavigationRoute();
      return activeKey !== null
        ? eligible.has(activeKey)
        : route.loading || !route.currentSessionKey;
    };
    const stableSelection = () => {
      const { activeKey } = this.sidebarRouteSelection();
      return (
        this.rowSelection.reusable &&
        routeHeld(activeKey, this.rowSelection.eligible) &&
        (!this.sessionData.activeSessionLineageRoot ||
          this.rowSelection.eligible.has(this.sessionData.activeSessionLineageRoot.key) ||
          areUiSessionKeysEquivalent(
            this.sessionData.activeSessionLineageRoot.key,
            this.selectedAgentMainSessionKey(
              this.sessionNavigationAgentId(this.sessionData.activeSessionLineageRoot),
            ),
          ))
      );
    };
    return this.rowsMemo.read(
      () => [...sidebarRowsInputs(this, navigationState, stableSelection()), this.sidebarEntries],
      () => {
        const stable = stableSelection();
        const { activeKey } = this.sidebarRouteSelection();
        this.referenceMemos = new Map();
        const roster = this.rosterSessionSource;
        const selected = this.expandedAgentId();
        const projected = projectSidebarAgentSessionRows({
          host: this,
          navigationState,
          selected,
          agentIds: roster?.agentIds ??
            (this.sessionData.sessionsAgentId === null
              ? this.context.agents.state.agentsList?.agents.map((agent) => agent.id)
              : undefined) ?? [selected],
          result: roster?.result,
          compareSessions: createSidebarSessionRowsComparator(this.readSidebarSessionSortOptions),
          resolveAttention: this.resolveSessionAttention,
          route: {
            sessionKey: this.sidebarNavigationRoute().currentSessionKey,
            activeKey,
            stable,
          },
          structure: {
            cache: this.rowsStructure,
            inputs: sidebarStructureInputs(
              this,
              navigationState,
              selected,
              roster?.agentIds,
              stable,
            ),
          },
          tree: { cache: this.sessionTree, inputs: sidebarTreeInputs(this) },
        });
        const rows = this.applySessionOwnerFilter(
          projectUnpinnedSessionRows(projected),
          this.selectedAgentSessionResult()?.owners,
        );
        this.attention.scheduleSessionSnoozeWake(
          sidebarSessionSnoozeWakeRows(
            this.sessionData,
            this.selectedAgentSessionResult(),
            navigationState,
          ).filter((row) => this.gatewayTimeForSavedPin(row) === undefined),
        );
        const adopted = this.catalogOnlySessionKeys(roster);
        const visible = adopted ? rows.filter((row) => !adopted.has(row.key)) : rows;
        let source: Map<string, GatewaySessionRow> | undefined;
        const held = (key: string) =>
          (source ??= new Map(
            (this.selectedAgentSessionResult()?.sessions ?? []).map((row) => [row.key, row]),
          )).get(key);
        const eligible = new Set<string>();
        const options = sidebarSessionVisibilityOptions(this, selected);
        // Reads only structural row fields and structure-key inputs, so answers hold until
        // the structure rebuilds. Bounded to the keys of the current roster.
        if (this.memberEligibility.revision !== this.rowsStructure.revision) {
          this.memberEligibility = { revision: this.rowsStructure.revision, byKey: new Map() };
          this.storedOutboxes?.retainSessions?.(this.rowsStructure.keys);
        }
        const { byKey: eligibleByKey } = this.memberEligibility;
        const canReuseMember = (row: GatewaySessionRow) =>
          !row.archived &&
          row.snoozedUntil === undefined &&
          !isSubagentSessionKey(row.key) &&
          !areUiSessionKeysEquivalent(
            row.key,
            this.selectedAgentMainSessionKey(this.sessionNavigationAgentId(row)),
          );
        const collect = (row: SidebarRecentSession) => {
          let member = eligibleByKey.get(row.key);
          if (member === undefined) {
            const listed = held(row.key);
            member = Boolean(
              listed &&
              canReuseMember(listed) &&
              sessionMatchesVisibleSessionScope(listed, options),
            );
            eligibleByKey.set(row.key, member);
          }
          if (member) {
            eligible.add(row.key);
          }
          row.children.forEach(collect);
        };
        visible.forEach(collect);
        if (!this.sessionsShowSystem) {
          for (const key of savedSessionReferences(this.sidebarEntries)) {
            const listed = held(key);
            if (listed && isSystemCreatedSessionRow(listed) && canReuseMember(listed)) {
              eligible.add(key);
            }
          }
        }
        this.rowSelection = {
          eligible,
          reusable: this.sessionsStatusFilter === "active" && routeHeld(activeKey, eligible),
        };
        return visible;
      },
    );
  }

  protected catalogOnlySessionKeys(roster = this.rosterSessionSource) {
    return roster ? null : adoptedCatalogSessionKeys(this.visibleSessionCatalogs());
  }

  selectedAgentSessionResult(agentId = this.expandedAgentId()): SessionsListResult | null {
    const roster = this.rosterSessionSource;
    return roster ? roster.result : this.sessionData.resultForAgent(agentId);
  }

  get gatewayPinWindow(): SessionsListResult | null | undefined {
    if (this.sidebarSnapshot || !usesGatewayTimedSessionPins(this.context.gateway.snapshot)) {
      return undefined;
    }
    return this.sidebarAgentsMode === "roster"
      ? (this.rosterSessionSource?.result ?? null)
      : this.selectedAgentSessionResult();
  }

  get gatewayPinTime(): number | undefined {
    const result = this.gatewayPinWindow;
    return result === undefined ? undefined : (result?.ts ?? 0);
  }

  readonly gatewayTimeForSavedPin = (row: Pick<GatewaySessionRow, "key" | "snoozedUntil">) =>
    row.snoozedUntil !== undefined && this.sessionOrganizer.isPersonalSessionPin(row.key)
      ? this.gatewayPinTime
      : undefined;

  selectedAgentMainSessionKey(agentId?: string): string {
    return resolveSidebarMainSessionKey({
      agentId: agentId ?? this.expandedAgentId(),
      agentsList: this.context.agents.state.agentsList,
      hello: this.context.gateway.snapshot.hello,
    });
  }

  get resolveSessionAttention() {
    return this.attention.readResolver();
  }

  projectHomeSession(
    row: GatewaySessionRow,
    agentId: string,
    navigationState = this.getSessionNavigationState(),
  ): SidebarHomeSession {
    let memo = this.homeMemos.get(agentId);
    if (!memo) {
      memo = new SidebarProjectionMemo<SidebarHomeSession>();
      this.homeMemos.set(agentId, memo);
    }
    return memoizedSidebarHome(memo, this, row, agentId, navigationState);
  }

  visibleHomeSession(agentId: string): SidebarRecentSession | null {
    return projectSidebarVisibleMainSession(this, agentId);
  }

  mainSessionRow(agentId?: string): GatewaySessionRow | null {
    const normalized = normalizeAgentId(agentId ?? this.expandedAgentId());
    const mainKey = this.selectedAgentMainSessionKey(normalized);
    return this.sessionProjection.mainSessionRow(
      mainKey,
      this.selectedAgentSessionResult(normalized)?.sessions ?? [],
      this.sessionData.activeSessionLineageRoot,
    );
  }

  readonly openMainSession = (agentId: string) => {
    if (!this.connected) {
      this.onNavigate?.(DEFAULT_SETTINGS_ROUTE);
      return;
    }
    this.clearSessionSelection();
    const mainAgentId = normalizeAgentId(agentId);
    this.selectSession(this.selectedAgentMainSessionKey(mainAgentId), mainAgentId);
  };

  isSessionChildrenExpanded(session: SidebarRecentSession): boolean {
    return this.sessionProjection.children.isExpanded(
      session.key,
      Boolean(
        session.snapshot &&
        session.children.length > 0 &&
        sidebarRouteBelow(session, this.sidebarRouteSelection()),
      ),
    );
  }

  isSessionChildrenFullyShown(sessionKey: string): boolean {
    return this.sessionProjection.children.isFullyShown(sessionKey);
  }

  toggleSessionChildren(session: SidebarRecentSession) {
    const { expanded } = this.sessionProjection.children.toggle(session.key);
    for (const key of session.childLoadParentKeys ?? [session.key]) {
      if (expanded) {
        this.sessionData.retryChildSessions(key);
      } else {
        this.sessionData.discardEmptyChildSessionSnapshot(key);
      }
    }
    this.invalidate();
  }

  showMoreChildren(sessionKey: string) {
    this.sessionProjection.children.showMore(sessionKey);
    this.invalidate();
  }

  agentUnreadCount(
    agentId: string,
    ids: readonly string[] | null = this.sessionData.chipUnreadAgentIds ?? null,
    expanded?: string,
  ): number {
    const normalized = normalizeAgentId(agentId);
    if (ids && normalized !== (expanded ?? this.expandedAgentId())) {
      return Number(ids.includes(normalized));
    }
    return this.sessionRowUnreadCount(normalized);
  }

  private sessionRowUnreadCount(agentId: string): number {
    const rows = this.selectedAgentSessionResult(agentId)?.sessions ?? [];
    return this.sessionProjection.agentUnreadCount(agentId, rows, this);
  }

  otherAgentsHaveUnread(agents: readonly { id: string }[]): boolean {
    // A pending chat can change the displayed chip before the expanded agent changes.
    const active = this.expandedAgentId();
    // Read once at the first eligible agent. A missing snapshot uses rows, while [] is final.
    let ids: readonly string[] | null | undefined;
    for (const { id } of agents) {
      const agentId = normalizeAgentId(id);
      if (agentId === active) {
        continue;
      }
      if (ids === undefined) {
        ids = this.sessionData.chipUnreadAgentIds ?? null;
        if (ids?.length === 0) {
          return false;
        }
      }
      if (ids ? ids.includes(agentId) : this.sessionRowUnreadCount(agentId) > 0) {
        return true;
      }
    }
    return false;
  }
}
