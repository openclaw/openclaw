import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Match, onSettled, Show, Switch } from "solid-js";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { isSessionRouteId } from "../app-route-paths.ts";
import { finishBootFrame } from "../app/boot-composer.ts";
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import type { NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import { listSelectableAgents } from "../lib/agents/display.ts";
import { t } from "../lib/reactive/i18n.ts";
import {
  buildCatalogSessionKey,
  catalogSessionKeyFromSearch,
} from "../lib/sessions/catalog-key.ts";
import type { CatalogProjectGrouping } from "../lib/sessions/catalog-project-grouping.ts";
import { projectSessionGroupId } from "../lib/sessions/grouping.ts";
import { showToast } from "../lib/toast.ts";
import { createSidebarNarrationLoader } from "./app-sidebar-narration-loader.ts";
import { SidebarPluginSection } from "./app-sidebar-pages.tsx";
import { SidebarPanelHeader } from "./app-sidebar-panel-headers.tsx";
import "./sidebar-attention.tsx";
import "./tooltip.ts";
import { renderSidebarRail } from "./app-sidebar-rail.tsx";
import { loadSidebarSessionCatalog } from "./app-sidebar-session-catalog-loader.ts";
import type { SessionCatalogGroupsRenderer } from "./app-sidebar-session-catalog-render.tsx";
import "../styles/sidebar-reorder.css";
import "../styles/app-sidebar.css";
import "../styles/sidebar-rail.css";
import "../styles/sidebar-pinned-agents.css";
import "../styles/sidebar-agent-roster.css";
import { renderSessionListToolbar } from "./app-sidebar-session-filter-summary.tsx";
import { renderSessionList as SessionList } from "./app-sidebar-session-list-render.tsx";
import { AppSidebarSessionNavigationElement } from "./app-sidebar-session-navigation.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import {
  loadStoredSidebarCatalogGrouping,
  sidebarSessionPagination,
  storeSidebarCatalogGrouping,
  type SidebarRecentSession,
  type SidebarToolActivity,
} from "./app-sidebar-session-types.ts";
import { loadSidebarPagination } from "./session-data-events.ts";
import { SessionOrganizer } from "./session-organizer.ts";
import { SidebarScrollContext, type createSidebarScroll } from "./sidebar-context-controller.ts";
import { createSidebarMenus } from "./sidebar-menus.tsx";
import { sidebarOnlineOrder } from "./sidebar-online-state.ts";
import { createSidebarPeople, SidebarPeoplePreferences } from "./sidebar-people.ts";
import { createSidebarRendererLoader } from "./sidebar-renderer-loader.tsx";
import {
  captureSidebarSnapshotModel,
  isSidebarSnapshotSettled,
} from "./sidebar-snapshot-capture.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";
import { createSidebarSnapshot } from "./sidebar-snapshot.ts";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { GatewaySidebarSkeleton } from "./solid/gateway-connection-view.tsx";
import { GatewayStatus } from "./solid/gateway-status.tsx";
import { Icon } from "./solid/icon.tsx";
import { PanelRefreshStatus } from "./solid/panel-refresh-status.tsx";
import { SidebarCommunityInvite } from "./solid/sidebar-community-invite.tsx";

const SidebarAgentRoster = lazy(() => import("./sidebar-agent-roster.tsx"), {
  export: "SidebarAgentRoster",
});
const SidebarAutomations = lazy(() => import("./app-sidebar-automations.tsx"), {
  export: "SidebarAutomations",
});
const SidebarPortals = lazy(() => import("./app-sidebar-portals.tsx"), {
  export: "SidebarPortals",
});
const SidebarCustomize = lazy(() => import("./app-sidebar-customize.tsx"), {
  export: "SidebarCustomize",
});

const SidebarOnline = lazy(() => import("./app-sidebar-online.tsx"), {
  export: "AppSidebarOnline",
});

function SidebarReady() {
  onSettled(() => finishBootFrame("sidebar"));
  return null;
}

export class AppSidebarOwner extends AppSidebarSessionNavigationElement implements SessionListHost {
  private readonly emptyNarrationLines = new Map<string, string>();
  private readonly emptyNarrationTools = new Map<string, SidebarToolActivity>();
  private readonly emptyObserverDigests = new Map<string, SessionObserverDigest>();
  override get sidebarNarrationLines() {
    return this.narration?.read().lines ?? this.emptyNarrationLines;
  }
  override get sidebarTools() {
    return this.narration?.read().tools ?? this.emptyNarrationTools;
  }
  override get sidebarObserverDigests() {
    return this.narration?.read().observerDigests ?? this.emptyObserverDigests;
  }

  isOrdinaryPinRoot(pin: SidebarRecentSession): boolean {
    if (pin.offPageRoot && !this.sessionInvolvingMeFilterActive) {
      return !this.catalogOnlySessionKeys()?.has(pin.key);
    }
    return this.selectedAgentSessionRows(this.getSessionNavigationState()).some(
      (row) => row.key === pin.key,
    );
  }

  override readonly sessionOrganizer = new SessionOrganizer(this, () => this.invalidate());
  override readonly sidebarMenus = createSidebarMenus({
    host: this,
    element: this.hostElement,
    commit: () => {
      this.invalidate();
      return this.updateComplete;
    },
  });
  readonly disposeMenus = this.sidebarMenus.dispose;
  readonly people = new SidebarPeoplePreferences(() => this.invalidate());
  peopleView?: ReturnType<typeof createSidebarPeople>;
  readonly snapshot = createSidebarSnapshot(this);
  scroll?: ReturnType<typeof createSidebarScroll>;

  override shouldPublishSessionData(): boolean {
    this.snapshot.synchronize();
    return (
      !this.sidebarSnapshot &&
      this.sessionProjection.shouldPublishSessionData(this, {
        sections: () =>
          this.zonedVisibleSections(this.selectedAgentSessionRows(this.getSessionNavigationState()))
            .sections,
        tree: () => this.visibleSessionTreeInOrder(),
        catalogs: () => this.sidebarSessionCatalogs(),
        ownerOptions: () => this.ownerOptions,
      })
    );
  }

  restoreSidebarSnapshot(model: SidebarSnapshotModel): void {
    this.legacyOtherLimit = undefined;
    this.sidebarSnapshot = model;
    this.navigationView = model.navigationView;
    this.sessionOrganizer.collapsedSessionSections = new Set([
      ...model.collapsedSections,
      ...[...this.collapsedSessionSections].filter((id) => id.startsWith("project-category:")),
    ]);
    const rows = [...model.pinnedSessions, ...model.sections.flatMap((section) => section.rows)];
    for (const row of rows) {
      rows.push(...row.children);
    }
    this.sessionProjection.children.restore(rows);
    this.people.sortMode = model.peopleSortMode;
    this.people.statusFilter = model.peopleStatusFilter;
    this.people.presenceFilter = model.peoplePresenceFilter;
    sidebarOnlineOrder(this).restore(model.onlineUsers, new Map(model.onlineCounts));
  }

  releaseSidebarSnapshot(): void {
    const snapshot = this.sidebarSnapshot;
    if (!snapshot) {
      return;
    }
    const cached = this.readSnapshotNavigation(snapshot);
    const other = cached.sections.find((section) => section.id === "ungrouped");
    const savedGrouping = snapshot.grouping ?? this.effectiveSessionsGrouping();
    if (other && snapshot.mode === "chip" && savedGrouping === this.effectiveSessionsGrouping()) {
      if (
        other.visibleRowCount &&
        savedGrouping !== "none" &&
        (!this.sessionData.visibleSessionLimits.has(this.sessionPage(other.id).key) ||
          other.visibleRowCount >
            (snapshot.sections.find((section) => section.id === other.id)?.visibleRowCount ?? 0))
      ) {
        this.sessionProjection.retainCachedChats(other.rows);
      }
      if (
        !snapshot.grouping &&
        this.legacyOtherLimit &&
        this.legacyOtherLimit > other.collapsedVisibleRowCount
      ) {
        this.sessionData.setVisibleSessionLimit(
          this.sessionPage(other.id).key,
          this.legacyOtherLimit,
        );
      }
    }
    const requestedSections = new Set(
      snapshot.mode === "chip"
        ? snapshot.sections
            .filter(({ id, visibleRowCount }) => {
              const key = sidebarSessionPagination(savedGrouping, id).key;
              return (this.sessionData.visibleSessionLimits.get(key) ?? 0) > visibleRowCount;
            })
            .map(({ id }) => id)
        : [],
    );
    const rows = this.reconciledSidebarZone().sessionRows;
    this.pinnedSessions.seed(
      snapshot.pinnedSessions.flatMap(({ key }) => {
        const row = rows.get(key);
        return row ? [row] : [];
      }),
    );
    if (snapshot.mode === "roster") {
      const limits = snapshot.sections.map(
        ({ id, visibleLimit }) =>
          [
            id,
            Math.max(sidebarSessionPagination("category", id).initialLimit, visibleLimit),
          ] as const,
      );
      this.rosterVisibleSessionLimits = new Map([...limits, ...this.rosterVisibleSessionLimits]);
    } else if (snapshot.grouping) {
      const grouping = snapshot.grouping;
      const limits = cached.sections.map(
        ({ id, visibleLimit, visibleRowCount }) =>
          [
            sidebarSessionPagination(grouping, id).key,
            Math.max(visibleLimit, visibleRowCount),
          ] as const,
      );
      this.sessionData.visibleSessionLimits = new Map([
        ...limits,
        ...this.sessionData.visibleSessionLimits,
      ]);
    }
    this.sidebarPluginSnapshot =
      this.context.plugins.registryStatus !== "complete"
        ? { entries: snapshot.entries, plugins: snapshot.plugins }
        : null;
    this.sidebarSnapshot = null;
    if (requestedSections.size > 0 && this.sessionData.sessionsResult?.hasMore) {
      void this.loadMoreSidebarSessions(requestedSections);
    }
  }

  clearSidebarSnapshot(): void {
    this.sidebarSnapshot = null;
    this.sidebarPluginSnapshot = null;
    this.sessionProjection.children.restore([]);
    sidebarOnlineOrder(this).clear();
    this.people.resetView();
    this.people.set("presenceFilter", "online");
  }

  sidebarSnapshotSettled(): boolean {
    return isSidebarSnapshotSettled(this);
  }

  captureSidebarSnapshot(): SidebarSnapshotModel | null {
    const rows = this.selectedAgentSessionRows(this.getSessionNavigationState());
    return captureSidebarSnapshotModel(
      this,
      this.context,
      rows,
      this.zonedVisibleSections(rows).sections,
    );
  }

  sessionGroupWorkspace(): string | undefined {
    return this.activeChipAgent().agent?.workspace;
  }

  readonly narrationLoader = createSidebarNarrationLoader(() =>
    this.isConnected ? this.narrationSyncInput() : null,
  );

  get narration() {
    return this.narrationLoader.read();
  }

  get nativeGatewaySnapshot(): NativeGatewaysSnapshot | null {
    // SAFETY: The macOS dashboard injects its encoded gateway snapshot at this key; browsers leave it unset.
    const snapshot = (window as Window & { __OPENCLAW_NATIVE_GATEWAYS__?: NativeGatewaysSnapshot })[
      "__OPENCLAW_NATIVE_GATEWAYS__"
    ];
    return snapshot && Array.isArray(snapshot.gateways) ? snapshot : null;
  }

  private readonly Catalog = lazy(
    async () => {
      const {
        memoizedSidebarCatalogRows,
        revealSidebarCatalogSelection,
        renderSessionCatalogGroups,
      } = await loadSidebarSessionCatalog();
      this.catalogRenderer = { memoizedSidebarCatalogRows, revealSidebarCatalogSelection };
      this.invalidate();
      return { renderSessionCatalogGroups };
    },
    { export: "renderSessionCatalogGroups" },
  );
  readonly catalogRendererImport = createSidebarRendererLoader(this.Catalog.preload);
  catalogProjectGrouping: CatalogProjectGrouping = loadStoredSidebarCatalogGrouping();

  override dismissTransientMenus(): boolean {
    const hadPersonCard = this.peopleView?.dismiss() ?? false;
    return super.dismissTransientMenus() || hadPersonCard;
  }

  override disconnectedCallback() {
    this.sidebarMenus.disconnect();
    this.sessionData.disconnect();
    this.peopleView?.dismiss();
    this.narrationLoader.disconnect();
    super.disconnectedCallback();
    this.snapshot.disconnect();
  }

  protected override willUpdate() {
    super.willUpdate();
    if (this.context.plugins.registryStatus === "complete") {
      this.sidebarPluginSnapshot = null;
    }
    if (this.sidebarMenus.agentMenuPosition !== null) {
      this.ensureAgentMenuIdentities();
      return;
    }
    const context = this.context;
    const client = context.gateway.snapshot.client;
    if (client && pendingReconnectReply(client)) {
      void context.connectionBootstrap.run(
        this,
        async () => {
          if (
            this.isConnected &&
            this.context === context &&
            context.gateway.snapshot.client === client
          ) {
            this.ensureAgentIdentities([this.expandedAgentId()]);
          }
        },
        { background: true },
      );
      return;
    }
    this.ensureAgentIdentities([this.expandedAgentId()]);
  }

  selectableAgents() {
    return listSelectableAgents(this.context.agents.state.agentsList?.agents ?? []);
  }

  ensureAgentMenuIdentities(): void {
    this.ensureAgentIdentities(this.selectableAgents().map((agent) => agent.id));
  }

  private ensureAgentIdentities(agentIds: readonly string[]): void {
    if (this.connected) {
      void this.context.agentIdentity.ensure(agentIds);
    }
  }

  narrationEnabled(): boolean {
    return (
      this.sidebarLiveActivity &&
      this.sidebarAgentsMode === "chip" &&
      this.navigationVisible &&
      !this.navigationCollapsed &&
      this.navigationView === "sessions" &&
      !this.contextualSidebar
    );
  }

  narrationSyncInput() {
    const gateway = this.context.gateway.snapshot;
    const enabled = this.narrationEnabled();
    return {
      enabled,
      connected: this.connected && gateway.phase === "connected",
      connectionIdentity: gateway.client,
      source: this.context.sessions,
      rows: enabled ? this.visibleSessionTreeInOrder() : [],
      openSessionKey: isSessionRouteId(this.activeRouteId) ? this.getRouteSessionKey() : "",
      agentId: this.selectedAgentIdForSessions(),
    };
  }

  override connectedCallback() {
    this.sidebarMenus.connect();
    this.sessionData.connect();
    this.snapshot.connect();
    super.connectedCallback();
  }

  override updated() {
    super.updated();
    const sections = this.zonedVisibleSections(
      this.selectedAgentSessionRows(this.getSessionNavigationState()),
    ).sections;
    const disclosure = this.sessionProjection.children;
    const { highlightedKey } = this.sidebarRouteSelection();
    for (const section of sections) {
      for (const row of section.rows) {
        if (row.key !== disclosure.selectedRootKey || row.key === highlightedKey) {
          continue;
        }
        if (
          disclosure.revealOnce("section:" + section.id) &&
          this.sessionOrganizer.collapsedSessionSections.has(section.id)
        ) {
          this.sessionOrganizer.toggleSection(section.id);
        }
        if (this.sessionsNestProjectGroups && section.project && row.category?.trim()) {
          const id = projectSessionGroupId(section.project.path, row.category.trim());
          if (disclosure.revealOnce("section:" + id) && this.collapsedSessionSections.has(id)) {
            this.sessionOrganizer.toggleSection(id);
          }
        }
        return;
      }
    }
    this.catalogRenderer?.revealSidebarCatalogSelection(this, this.sidebarSessionCatalogs());
  }

  toggleSessionMenu(session: SidebarRecentSession, trigger: HTMLElement): void {
    if (this.sidebarMenus.sessionMenu?.session.key === session.key) {
      this.sidebarMenus.closeSessionMenu();
      return;
    }
    const rect = trigger.getBoundingClientRect();
    this.sidebarMenus.openSessionMenu(session, rect.right, rect.bottom + 4, trigger);
  }

  toggleSection(sectionId: string): void {
    if (!this.collapsedSessionSections.has(sectionId)) {
      this.sessionProjection.resetMembership(sectionId);
    }
    this.sessionOrganizer.toggleSection(sectionId);
  }

  setVisibleSessionLimit(sectionId: string, limit: number): void {
    if (this.sidebarSnapshot && !this.sidebarSnapshot.grouping && sectionId === "ungrouped") {
      this.legacyOtherLimit = limit;
      this.invalidate();
      return;
    }
    const grouped = this.sidebarAgentsMode === "roster" && sectionId.startsWith("agent:");
    const { key, initialLimit } = this.sessionPage(sectionId);
    const previousLimit =
      (grouped ? this.rosterVisibleSessionLimits : this.sessionData.visibleSessionLimits).get(
        key,
      ) ?? initialLimit;
    if (limit <= previousLimit) {
      this.sessionProjection.resetMembership(sectionId);
    } else if (
      !grouped &&
      this.sessionData.sessionsResult?.hasMore &&
      !loadSidebarPagination.peek()
    ) {
      void loadSidebarPagination().catch(() => undefined);
    }
    if (grouped) {
      this.rosterVisibleSessionLimits = new Map(this.rosterVisibleSessionLimits).set(key, limit);
      this.invalidate();
    } else {
      this.sessionData.setVisibleSessionLimit(key, limit);
      if (this.sidebarSnapshot) {
        this.invalidate();
      }
    }
  }

  resetVisibleSessionLimit(sectionId: string): void {
    const snapshot = this.sidebarSnapshot;
    const saved =
      snapshot && !snapshot.grouping && sectionId === "ungrouped"
        ? snapshot.sections.find((section) => section.id === sectionId)
        : undefined;
    this.setVisibleSessionLimit(
      sectionId,
      saved?.collapsedVisibleRowCount || this.sessionPage(sectionId).initialLimit,
    );
  }

  async loadMoreSidebarSessions(requestedSections?: ReadonlySet<string>): Promise<void> {
    const sessions = this.context.sessions;
    const scope = sessions.captureConnectionScope();
    if (!scope || this.sessionData.sessionsLoading) {
      return;
    }
    const selection = () =>
      JSON.stringify([
        this.sessionData.sessionListQuery(this.expandedAgentId()),
        this.sidebarAgentsMode,
        this.effectiveSessionsGrouping(),
        this.sessionsShowCron,
      ]);
    const initial = selection();
    const isCurrent = () =>
      this.isConnected &&
      this.context.sessions === sessions &&
      sessions.isConnectionScopeCurrent(scope) &&
      selection() === initial;
    const paging =
      loadSidebarPagination.peek() ??
      (await loadSidebarPagination().catch(() => {
        if (isCurrent()) {
          showToast({
            message: `${t("lazyView.errorTitle")} ${t("lazyView.genericSubtitle")}`,
            severity: "error",
          });
        }
      }));
    if (paging && isCurrent() && !this.sessionData.sessionsLoading) {
      return paging.loadMoreSidebarSessions(this, isCurrent, requestedSections);
    }
  }

  setCatalogProjectGrouping(next: CatalogProjectGrouping): void {
    storeSidebarCatalogGrouping(next);
    this.catalogProjectGrouping = next;
    this.invalidate();
  }

  renderSessionsBody() {
    const host = () => this;
    const navigationState = createMemo(() => host().getSessionNavigationState());
    const visibleSessions = createMemo(() => host().selectedAgentSessionRows(navigationState()));
    const groups = createMemo(() => host().zonedVisibleSections(visibleSessions()));
    const expandedAgentId = createMemo(() => host().expandedAgentId());
    const catalogs = createMemo(() => host().sidebarSessionCatalogs());
    const catalogRouteSessionKey = createMemo(() => {
      const terminalCatalog =
        host().activeRouteId === "terminal"
          ? catalogSessionKeyFromSearch(
              host().context.router.getState().matches[0]?.location.search ?? "",
            )
          : null;
      return terminalCatalog
        ? buildCatalogSessionKey(terminalCatalog, expandedAgentId())
        : isSessionRouteId(host().activeRouteId)
          ? host().getRouteSessionKey()
          : "";
    });
    const LoadCatalogRenderer = () => {
      onSettled(() => {
        void this.catalogRendererImport.load().catch(() => undefined);
      });
      return null;
    };
    const LazyCatalog = this.Catalog;
    const Boundary = this.catalogRendererImport.Boundary;
    const Catalog: SessionCatalogGroupsRenderer = (props) => (
      <Boundary>
        <LazyCatalog {...props} />
      </Boundary>
    );
    const NativeList = () => (
      <>
        <SidebarReady />
        <SessionList
          host={host()}
          empty={
            visibleSessions().length === 0 &&
            (host().sessionsStatusFilter !== "active" ||
              !host().sessionData.sessionsResult?.hasMore)
          }
          sections={groups().sections}
          nativeSessionsHaveMore={groups().needsListButton === true}
          nativeSessionsLoading={host().sessionData.sessionsLoading}
          catalogRenderer={Catalog}
          catalogs={{
            catalogs: catalogs(),
            basePath: host().basePath,
            routeSessionKey: catalogRouteSessionKey(),
            newSessionAgentId: expandedAgentId(),
            mainKey: host().sessionMainKey(),
            loadingMoreCatalogIds: host().sessionData.loadingMoreSessionCatalogIds,
            projectGrouping: host().catalogProjectGrouping,
            projectedRows: host().catalogSessionRows(),
            catalogOpenTarget: host().catalogOpenTarget,
            terminalAvailable: host().terminalAvailable,
          }}
        />
      </>
    );
    return (
      <>
        <Show
          when={
            catalogs().length > 0 || host().sessionData.sessionCatalogRefreshStatus.error !== null
          }
        >
          <LoadCatalogRenderer />
        </Show>
        <Show when={host().sidebarAgentsMode === "roster"} fallback={<NativeList />}>
          <SidebarViewBoundary>
            <SidebarReady />
            <SidebarAgentRoster
              host={host()}
              active={
                host().navigationVisible &&
                host().navigationView === "sessions" &&
                !host().contextualSidebar
              }
              sections={groups().sections}
            />
          </SidebarViewBoundary>
        </Show>
      </>
    );
  }

  renderSidebar(
    Sessions: () => JSX.Element,
    scroll: ReturnType<typeof createSidebarScroll>,
    snapshot: { pending(): boolean; saved(): boolean },
    notifications: JSX.Element,
  ): JSX.Element {
    const SidebarFrame = () => {
      const scrollRef = scroll.createRef();
      const rail = renderSidebarRail(this);
      const toolbar = renderSessionListToolbar(this);
      const menus = this.sidebarMenus.render(this);
      return (
        <aside
          class="sidebar sidebar--rail"
          data-snapshot-state={this.sidebarSnapshot ? "cached" : "live"}
          data-snapshot-saved={String(snapshot.saved())}
          onContextMenu={(event) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest("input, textarea, [contenteditable]")
            ) {
              event.preventDefault();
            }
          }}
        >
          {rail}
          <div class="sidebar-shell" onMouseDown={beginNativeWindowDragFromTopInset}>
            <div
              class="sidebar-shell__content"
              aria-busy={this.connectionPending ? "true" : undefined}
            >
              <Show when={!this.connectionPending} fallback={<GatewaySidebarSkeleton />}>
                {}
                <SidebarPanelHeader host={this} toolbar={toolbar} />
                <div
                  ref={scrollRef}
                  class={["sidebar-shell__body", `sidebar-shell__body--scroll-${scroll.state()}`]}
                  onScroll={scroll.onScroll}
                >
                  <SidebarScrollContext value={scroll}>
                    <Switch
                      fallback={
                        <>
                          <div
                            ref={scroll.createContentRef()}
                            class="sidebar-session-content"
                            hidden={Boolean(this.contextualSidebar)}
                            aria-busy={this.sessionOwnerFilterPending ? "true" : undefined}
                          >
                            <Show
                              when={!this.sessionOwnerFilterPending}
                              fallback={<SidebarReady />}
                            >
                              <Sessions />
                            </Show>
                          </div>
                          {this.contextualSidebar?.render(
                            this.contextualSidebar.data,
                            this.contextualSidebar.loaderPending,
                            true,
                          )}
                        </>
                      }
                    >
                      <Match when={this.navigationView === "automations"}>
                        <SidebarViewBoundary>
                          <SidebarReady />
                          <SidebarAutomations host={this} />
                        </SidebarViewBoundary>
                      </Match>
                      <Match when={this.navigationView === "portals"}>
                        <SidebarViewBoundary>
                          <SidebarReady />
                          <SidebarPortals host={this} />
                        </SidebarViewBoundary>
                      </Match>
                      <Match when={this.navigationView === "customize"}>
                        <SidebarViewBoundary>
                          <SidebarReady />
                          <SidebarCustomize host={this} />
                        </SidebarViewBoundary>
                      </Match>
                      <Match when={this.navigationView === "online"}>
                        <SidebarViewBoundary>
                          <SidebarReady />
                          <SidebarOnline host={this} />
                        </SidebarViewBoundary>
                      </Match>
                      <Match when={this.navigationView === "plugin"}>
                        <SidebarViewBoundary>
                          <SidebarReady />
                          <SidebarPluginSection host={this} />
                        </SidebarViewBoundary>
                      </Match>
                    </Switch>
                  </SidebarScrollContext>
                </div>
                <Show when={!this.contextualSidebar && this.sessionsStatusFilter !== "archived"}>
                  <PanelRefreshStatus
                    status={this.sessionData.sessionCatalogRefreshStatus}
                    {...{ className: "sidebar-session-error sidebar-session-catalog-error" }}
                  />
                </Show>
                <Show when={this.gatewayStatus?.kind === "reconnecting"}>
                  <div class="sidebar-shell__connection">
                    <GatewayStatus {...this.gatewayStatus!} row />
                  </div>
                </Show>
              </Show>
            </div>
            {notifications}
            <Show when={this.devGitBranch}>
              <div class="sidebar-shell__footer">
                <openclaw-tooltip prop:content={this.devGitBranch ?? undefined}>
                  <div class="sidebar-footer-branch">
                    <span class="sidebar-footer-branch__icon" aria-hidden="true">
                      <Icon name="gitBranch" />
                    </span>
                    <span class="sidebar-footer-branch__name">{this.devGitBranch}</span>
                  </div>
                </openclaw-tooltip>
              </div>
            </Show>
            <Show
              when={
                this.context.theme.branding.communityLinks &&
                this.context.config.current.communityInvite &&
                this.communityInviteAllowed
              }
            >
              <SidebarCommunityInvite
                mode={this.context.theme.resolvedMode}
                onDismiss={() => this.navigationViewElements.get(this.navigationView)?.focus()}
              />
            </Show>
          </div>
          {menus}
        </aside>
      );
    };
    return (
      <Show when={!snapshot.pending()}>
        <SidebarFrame />
      </Show>
    );
  }
}
