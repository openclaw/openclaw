import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { isSystemCreatedSessionRow } from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { serializeSidebarEntry } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { createQuestionPromptState } from "../app/question-prompt.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { usesGatewayTimedSessionPins } from "../lib/gateway-methods.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import {
  collectKnownSessionGroups,
  type SidebarSessionsGrouping,
} from "../lib/sessions/grouping.ts";
import { runSessionNavigationIntent } from "../lib/sessions/navigation-handoff.ts";
import { sessionMatchesVisibleSessionScope } from "../lib/sessions/navigation.ts";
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
  sidebarSessionVisibilityOptions,
  type SidebarHomeSession,
  type SidebarReferenceMemo,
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
import type { SidebarCatalogRuntime } from "./app-sidebar-session-catalog-row.ts";
import {
  adoptedCatalogSessionKeys,
  type SidebarSessionCatalog,
} from "./app-sidebar-session-catalogs.ts";
import { findSidebarHovercardRow } from "./app-sidebar-session-lookup.ts";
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
  restoreSnapshotNavigation,
  selectSidebarSessionRows,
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
import {
  loadStoredHiddenSessionCatalogIds,
  loadStoredSidebarProjectGroups,
  loadStoredSidebarSessionSortMode,
  loadStoredSidebarSessionStatusFilter,
  loadStoredSidebarSessionsGrouping,
  loadStoredSidebarSessionsShowCron,
  loadStoredSidebarSessionsShowPreview,
  loadStoredSidebarSessionsShowSystem,
  resolveSidebarSessionSortMode,
  storeSidebarProjectGroups,
  storeSidebarSessionSortMode,
  type SidebarEmptyGroupsMode,
  type SidebarRecentSession,
  type SidebarToolActivity,
  type SidebarSessionSortMode,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionAttention } from "./session-attention.ts";
import { SessionDataOwner } from "./session-data.ts";
import type { SessionOrganizer } from "./session-organizer.ts";
import { SessionOwnerFilter } from "./session-owner-filter.ts";
import { SidebarEmptyGroupsPreference } from "./sidebar-empty-groups.ts";
import type { SidebarMenus } from "./sidebar-menus.tsx";
import { SidebarProjectionMemo, SidebarSessionRowProjection } from "./sidebar-projection-cache.ts";
import {
  memoizedSidebarCatalogs,
  memoizedSidebarHome,
  memoizedSidebarSections,
  projectSidebarNavigation,
  sidebarNavigationInputs,
  sidebarRowsInputs,
  type SidebarProjectionHost,
} from "./sidebar-projection-memo.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";
import { mountedViewerSessionKeys } from "./solid/viewer-facepile.tsx";

// This immutable empty projection has no connection or session-specific facts.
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
    | { context: ApplicationContext; collapsedAgentIds: ReadonlySet<string> }
    | undefined;
  private readonly rosterSourceMemo = new SidebarProjectionMemo<
    NonNullable<SidebarProjectionHost["rosterSessionSource"]>
  >();

  get rosterSessionSource() {
    const context = this.context;
    if (this.sidebarAgentsMode !== "roster") {
      return null;
    }
    // Cache release and row projection read the same owner before the child renders.
    const { result: acceptedResult, cards, involvingMe } = rosterActivityStore(context).snapshot;
    const result = involvingMe === this.sessionInvolvingMeFilterActive ? acceptedResult : null;
    const agentIds = cards.map((card) => card.id);
    if (this.admittedRoster?.context !== context) {
      this.admittedRoster = undefined;
    }
    // Parked queries retain the card selection last presented by this owner.
    if (this.navigationVisible && this.navigationView === "sessions" && !this.contextualSidebar) {
      const visibleIds = (this.sidebarSnapshot?.cards ?? cards).map((card) => card.id);
      const previous = this.admittedRoster?.collapsedAgentIds;
      if (previous?.size !== visibleIds.length || visibleIds.some((id) => !previous.has(id))) {
        this.admittedRoster = { context, collapsedAgentIds: new Set(visibleIds) };
      }
    }
    const collapsedAgentIds = this.admittedRoster?.collapsedAgentIds;
    if (!collapsedAgentIds) {
      return null;
    }
    return this.rosterSourceMemo.read(
      () => [context, result, collapsedAgentIds, ...agentIds],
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
  private readonly selectedRowsMemo = new SidebarProjectionMemo<SidebarRecentSession[]>();
  private rowSelection = { eligible: new Set<string>(), reusable: false };
  private referenceMemo: SidebarReferenceMemo = new SidebarProjectionMemo();
  private readonly catalogsMemo = new SidebarProjectionMemo<SidebarSessionCatalog[]>();
  private readonly catalogRowsMemo = new SidebarProjectionMemo<
    ReadonlyMap<string, SidebarRecentSession>
  >();
  private readonly sectionsMemo = new SidebarProjectionMemo<SidebarVisibleSections>();
  private readonly homeMemos = new Map<string, SidebarProjectionMemo<SidebarHomeSession>>();
  readonly sessionOwnerFilter = new SessionOwnerFilter(
    () => this.context.gateway,
    () => {
      this.pinnedSessions.synchronize(true);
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
    // A refresh can temporarily invalidate the owner facet. Render Created
    // without discarding People until an authoritative single-owner list arrives.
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

  private readonly sessionSelection = createSidebarSessionSelection(
    () => this.visibleSessionRowsInOrder(),
    () => this.invalidate(),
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

  // Adopted-key exclusion and rendering share this projection so hidden catalogs
  // never remove their adopted rows from the regular session list.
  visibleSessionCatalogs = () => visibleSidebarSessionCatalogs(this);

  protected catalogRenderer?: SidebarCatalogRuntime;

  catalogSessionRows = (): ReadonlyMap<string, SidebarRecentSession> =>
    this.catalogRenderer?.memoizedSidebarCatalogRows(
      this.catalogRowsMemo,
      this,
      this.sidebarSessionCatalogs(),
    ) ?? EMPTY_CATALOG_ROWS;

  protected sidebarSessionCatalogs = () => {
    // Catalogs consume the rows stage's resolved owner.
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
  readonly attentionQuestions = createQuestionPromptState(() => {});
  declare attention: SessionAttention;

  abstract get sidebarNarrationLines(): ReadonlyMap<string, string>;
  abstract get sidebarTools(): ReadonlyMap<string, SidebarToolActivity>;
  abstract get sidebarObserverDigests(): ReadonlyMap<string, SessionObserverDigest>;
  declare readonly sessionOrganizer: SessionOrganizer;
  declare readonly sidebarMenus: SidebarMenus;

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
      // Menu state writes belong after the preparation memo commits.
      void this.updateComplete.then(
        (committed) => committed && this.sidebarMenus.closePositionedMenu("sessionSort"),
      );
    }
    super.willUpdate();
  }

  override disconnectedCallback() {
    // The same host moves between desktop and drawer synchronously.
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

  childSessionParents(): Set<string> {
    return this.sessionProjection.childSessionParents(
      [...this.visibleSessionRowsInOrder(), ...this.catalogSessionRows().values()],
      this,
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
    // A row event can precede the create response. Keep authoritative membership,
    // but render only the non-actionable handoff until the response admits it.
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
    // Build links only for rendered rows, after full-roster projection and pagination.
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

  /** Collapsed zones keep full rows for true header counts and status dots. */
  protected zonedVisibleSections(rows: SidebarRecentSession[]): SidebarVisibleSections {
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

  private readSnapshotNavigation(model: SidebarSnapshotModel) {
    const selectedKey = this.getRouteSessionKey();
    return this.snapshotNavigation.read(
      () => [model, selectedKey],
      () => restoreSnapshotNavigation(model, selectedKey),
    );
  }

  reconciledSidebarZone(rows?: SidebarRecentSession[]) {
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
      this.referenceMemo,
    );
  }

  /** Explicit personal unpins remove a reference, never shared session metadata. */
  pruneSidebarSessionEntry(key: string) {
    const serialized = serializeSidebarEntry({ type: "session", key });
    if (!this.sidebarEntries.includes(serialized)) {
      return;
    }
    this.onUpdateSidebarEntries?.(this.sidebarEntries.filter((entry) => entry !== serialized));
  }

  protected visibleSessionRowsInOrder = (): SidebarRecentSession[] => {
    const rows = this.selectedAgentSessionRows(this.getSessionNavigationState());
    const { visibleRows } = this.zonedVisibleSections(rows);
    return sidebarVisibleRowsInOrder(this.reconciledSidebarZone(rows), visibleRows, this);
  };

  protected visibleSessionTreeInOrder(): SidebarRecentSession[] {
    return this.sessionProjection.visibleTree(this.visibleSessionRowsInOrder(), this);
  }

  selectedVisibleSessions(): SidebarRecentSession[] {
    if (this.selectedSessionKeys.size === 0) {
      return [];
    }
    return this.visibleSessionRowsInOrder().filter((row) => this.selectedSessionKeys.has(row.key));
  }

  canPreviewBatchGroupMove(category: string, rows: readonly SidebarRecentSession[]): boolean {
    if (
      this.sidebarSnapshot ||
      this.effectiveSessionsGrouping() !== "category" ||
      this.sessionsStatusFilter !== "active" ||
      this.sessionOwnerFilterActive ||
      this.sessionInvolvingMeFilterActive ||
      !this.knownSessionGroups().includes(category)
    ) {
      return false;
    }
    const { sections } = this.zonedVisibleSections(
      this.selectedAgentSessionRows(this.getSessionNavigationState()),
    );
    const destination = sections.find((section) => section.id === "category:" + category);
    if (
      !destination?.renderHeader ||
      destination.revealOnOpen ||
      this.collapsedSessionSections.has(destination.id) ||
      destination.totalRowCount !== destination.visibleRowCount
    ) {
      return false;
    }
    let moving = 0;
    for (const row of rows) {
      if (
        row.kind !== "direct" ||
        !row.sessionId ||
        !row.category ||
        row.snapshot ||
        row.pinned ||
        this.sessionOrganizer.isPersonalSessionPin(row.key) ||
        row.isChild ||
        row.spawnedBy ||
        row.sidebarRoot ||
        row.offPageRoot ||
        !row.pinnable ||
        row.childSessionKeys.length > 0 ||
        row.children.length > 0 ||
        row.incognito ||
        row.archived ||
        !sections.some(
          (section) => section.id === "category:" + row.category && section.rows.includes(row),
        )
      ) {
        return false;
      }
      moving += Number(row.category !== category);
    }
    return moving > 1 && destination.visibleRowCount + moving <= destination.visibleLimit;
  }

  handleSessionRowClick(event: MouseEvent, session: SidebarRecentSession) {
    handleSidebarSessionRowClick(event, session, this.sessionSelection, (key) =>
      this.selectSession(key, undefined, session),
    );
  }

  /** Chip switching selects the agent for the application. */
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
      // The shell's key still names the previous chat while a provisional one is open.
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
    // Skills uses the shared agent selection in place; opening chat would
    // discard the discovery page instead of updating its workspace scope.
    if (this.activeRouteId !== "skills") {
      // The last hello still supplies routing defaults for this Gateway during reconnect.
      // Chat owns loading and send readiness; switching here only changes navigation.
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
        this.onNavigate?.("appearance");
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

  /** Menus act on folded hidden-run state, which only the rendered tree keeps. */
  findSidebarMenuSessionByKey(sessionKey: string): SidebarRecentSession | undefined {
    return (
      findSidebarSessionInTree(
        this.selectedAgentSessionRows(this.getSessionNavigationState()),
        (row) => row.key === sessionKey,
      ) ?? this.findSidebarSessionByKey(sessionKey)
    );
  }

  findSidebarHovercardRowByKey(sessionKey: string) {
    return findSidebarHovercardRow(
      this,
      sessionKey,
      this.selectedAgentSessionRows(this.getSessionNavigationState()),
    );
  }

  /** Personal windows retain their configured-agent scope while the chat selection changes. */
  protected selectedAgentSessionRows(
    navigationState: SidebarSessionNavigationState,
  ): SidebarRecentSession[] {
    if (this.sidebarSnapshot) {
      return this.readSnapshotNavigation(this.sidebarSnapshot).visibleRows;
    }
    const stableSelection = () =>
      this.rowSelection.reusable &&
      this.rowSelection.eligible.has(navigationState.activeRowKey ?? "") &&
      (!this.sessionData.activeSessionLineageRoot ||
        this.rowSelection.eligible.has(this.sessionData.activeSessionLineageRoot.key) ||
        areUiSessionKeysEquivalent(
          this.sessionData.activeSessionLineageRoot.key,
          this.selectedAgentMainSessionKey(
            this.sessionNavigationAgentId(this.sessionData.activeSessionLineageRoot),
          ),
        ));
    const structuralRows = this.rowsMemo.read(
      () => [...sidebarRowsInputs(this, navigationState, stableSelection()), this.sidebarEntries],
      () => {
        // Pins, presence and narration consume the same admitted row projection.
        this.referenceMemo = new SidebarProjectionMemo();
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
        const source = new Map(
          (this.selectedAgentSessionResult()?.sessions ?? []).map((row) => [row.key, row]),
        );
        const eligible = new Set<string>();
        const options = sidebarSessionVisibilityOptions(this, selected);
        const canReuseMember = (row: GatewaySessionRow) =>
          !row.archived &&
          row.snoozedUntil === undefined &&
          !isSubagentSessionKey(row.key) &&
          !areUiSessionKeysEquivalent(
            row.key,
            this.selectedAgentMainSessionKey(this.sessionNavigationAgentId(row)),
          );
        const collect = (row: SidebarRecentSession) => {
          const held = source.get(row.key);
          // Deep links, Home, archives and snoozes retain the full projection path.
          if (held && canReuseMember(held) && sessionMatchesVisibleSessionScope(held, options)) {
            eligible.add(row.key);
          }
          row.children.forEach(collect);
        };
        visible.forEach(collect);
        // Explicit system pins stay outside the ordinary forest even when selected.
        if (!this.sessionsShowSystem) {
          for (const key of savedSessionReferences(this.sidebarEntries).keys()) {
            const held = source.get(key);
            if (held && isSystemCreatedSessionRow(held) && canReuseMember(held)) {
              eligible.add(key);
            }
          }
        }
        this.rowSelection = {
          eligible,
          reusable:
            this.sessionsStatusFilter === "active" &&
            eligible.has(navigationState.activeRowKey ?? ""),
        };
        return visible;
      },
    );
    return this.selectedRowsMemo.read(
      () => [
        structuralRows,
        navigationState.activeRowKey,
        navigationState.routeSessionKey,
        navigationState.highlightCurrentSession,
      ],
      () => selectSidebarSessionRows(structuralRows, navigationState),
    );
  }

  protected catalogOnlySessionKeys(roster = this.rosterSessionSource) {
    return roster ? null : adoptedCatalogSessionKeys(this.visibleSessionCatalogs());
  }

  private selectedAgentSessionResult(agentId = this.expandedAgentId()): SessionsListResult | null {
    const roster = this.rosterSessionSource;
    return roster ? roster.result : this.sessionData.resultForAgent(agentId);
  }

  // Chip and all-agent mode observe different windows. Their own list owners
  // reread at activityExpiresAt; never borrow the table or another agent's ts.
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
    // A descriptor may arrive first. Keep a dated pin asleep until its window has a receipt.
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

  projectHomeSession(row: GatewaySessionRow, agentId: string): SidebarHomeSession {
    let memo = this.homeMemos.get(agentId);
    if (!memo) {
      memo = new SidebarProjectionMemo<SidebarHomeSession>();
      this.homeMemos.set(agentId, memo);
    }
    return memoizedSidebarHome(memo, this, row, agentId);
  }

  /** Header metadata follows session filters; Home navigation and child hydration do not. */
  visibleHomeSession(agentId: string): SidebarRecentSession | null {
    return projectSidebarVisibleMainSession(this, agentId);
  }

  /** Gateway row backing the identity card (unread/running state), if loaded. */
  mainSessionRow(agentId?: string): GatewaySessionRow | null {
    const normalized = normalizeAgentId(agentId ?? this.expandedAgentId());
    const mainKey = this.selectedAgentMainSessionKey(normalized);
    return this.sessionProjection.mainSessionRow(
      mainKey,
      this.selectedAgentSessionResult(normalized)?.sessions ?? [],
      this.sessionData.activeSessionLineageRoot,
    );
  }

  /** Identity-card click: the agent's rolling main session, or Settings offline. */
  readonly openMainSession = (agentId: string) => {
    if (!this.connected) {
      this.onNavigate?.("appearance");
      return;
    }
    this.clearSessionSelection();
    const mainAgentId = normalizeAgentId(agentId);
    this.selectSession(this.selectedAgentMainSessionKey(mainAgentId), mainAgentId);
  };

  isSessionChildrenExpanded(session: SidebarRecentSession): boolean {
    return this.sessionProjection.children.isExpanded(
      session.key,
      Boolean(session.snapshot && session.containsActiveDescendant),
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

  agentUnreadCount(agentId: string): number {
    const normalized = normalizeAgentId(agentId);
    const rows = this.selectedAgentSessionResult(normalized)?.sessions ?? [];
    return this.sessionProjection.agentUnreadCount(normalized, rows, this);
  }

  otherAgentsHaveUnread(): boolean {
    return this.sessionProjection.otherAgentsHaveUnread(this);
  }
}
