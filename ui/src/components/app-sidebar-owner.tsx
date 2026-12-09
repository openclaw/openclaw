import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Match, onSettled, Show, Switch } from "solid-js";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { isSessionRouteId } from "../app-route-paths.ts";
import { finishBootFrame } from "../app/boot-composer.ts";
import type { NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import {
  buildCatalogSessionKey,
  catalogSessionKeyFromSearch,
} from "../lib/sessions/catalog-key.ts";
import type { CatalogProjectGrouping } from "../lib/sessions/catalog-project-grouping.ts";
import { projectSessionGroupId } from "../lib/sessions/grouping.ts";
import { isSubagentSessionKey } from "../lib/sessions/session-key.ts";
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
import type {
  RenderableSessionSection,
  SessionListHost,
} from "./app-sidebar-session-render-types.ts";
import {
  loadStoredSidebarCatalogGrouping,
  SIDEBAR_SESSION_PAGE_SIZE,
  sidebarSessionPagination,
  storeSidebarCatalogGrouping,
  type SidebarRecentSession,
  type SidebarToolActivity,
} from "./app-sidebar-session-types.ts";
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
    // Involving me requires membership in the roster returned by the Gateway.
    if (pin.offPageRoot && !this.sessionInvolvingMeFilterActive) {
      return !this.catalogOnlySessionKeys()?.has(pin.key);
    }
    return this.selectedAgentSessionRows(this.getSessionNavigationState()).some(
      (row) => row.key === pin.key,
    );
  }

  override readonly sessionOrganizer = new SessionOrganizer(this, () => this.invalidate());
  // Native sidebar custody outlives provider/view roots.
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
  // A connected host retains its pending boot read when Solid recreates the view.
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
    const rows = this.reconciledSidebarZone().sessionRows;
    this.pinnedSessions.seed(
      snapshot.pinnedSessions.flatMap(({ key }) => {
        const row = rows.get(key);
        return row ? [row] : [];
      }),
    );
    // Newer pagination choices override the saved view, independently per mode.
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
      const limits = snapshot.sections.map(
        ({ id, visibleLimit }) =>
          [sidebarSessionPagination(grouping, id).key, visibleLimit] as const,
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

  // Catalog rows load when their keyed section needs them.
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
    // An open switcher tracks roster/reconnect updates; otherwise only hydrate
    // the active card and avoid background RPCs for every configured agent.
    const identityIds =
      this.sidebarMenus.agentMenuPosition === null
        ? [this.expandedAgentId()]
        : this.activeChipAgent().agents.map((agent) => agent.id);
    this.ensureAgentIdentities(identityIds);
  }

  ensureAgentIdentities(agentIds: readonly string[]): void {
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
    for (const section of sections) {
      for (const row of section.rows) {
        if (row.key !== disclosure.selectedRootKey || row.visuallyActive) {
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
    const grouped = this.sidebarAgentsMode === "roster" && sectionId.startsWith("agent:");
    const grouping = this.effectiveSessionsGrouping();
    const { key, initialLimit } = sidebarSessionPagination(grouping, sectionId);
    const previousLimit =
      (grouped ? this.rosterVisibleSessionLimits : this.sessionData.visibleSessionLimits).get(
        key,
      ) ?? initialLimit;
    if (limit < previousLimit) {
      this.sessionProjection.resetMembership(sectionId);
    }
    if (grouped) {
      this.rosterVisibleSessionLimits = new Map(this.rosterVisibleSessionLimits).set(key, limit);
      this.invalidate();
    } else {
      this.sessionData.setVisibleSessionLimit(key, limit);
    }
  }

  resetVisibleSessionLimit(sectionId: string): void {
    this.setVisibleSessionLimit(
      sectionId,
      sidebarSessionPagination(this.effectiveSessionsGrouping(), sectionId).initialLimit,
    );
  }

  loadMoreSidebarSessions(section?: RenderableSessionSection): Promise<void> {
    const projection = this.sessionProjection;
    if (!section) {
      return projection.groupWindow?.pending ?? this.readSidebarPages();
    }
    if (projection.groupWindow?.pending && projection.groupWindow.readers.has(section.id)) {
      return projection.groupWindow.pending;
    }
    if (
      this.revealHeldPage(section) ||
      (this.sessionData.sessionsLoading && !projection.groupWindow?.pending)
    ) {
      return Promise.resolve();
    }
    projection.groupWindow ??= { readers: new Set() };
    const window = projection.groupWindow;
    window.readers.add(section.id);
    window.pending ??= this.readSidebarPages(window).finally(() => {
      window.readers.clear();
      window.pending = undefined;
      projection.revision++;
      this.invalidate();
    });
    projection.revision++;
    this.invalidate();
    return window.pending;
  }

  async recoverSidebarContinuation(): Promise<void> {
    const generation = this.sessionData.sessionScopeGeneration;
    await this.sessionProjection.groupWindow?.pending;
    if (this.sessionData.sessionsLoading) {
      await this.sessionData.refreshSidebarSessions();
    }
    if (
      this.sessionData.sessionScopeGeneration === generation &&
      this.sessionData.sidebarContinuationBlocked
    ) {
      await this.readSidebarPages(undefined, true);
    }
  }

  private revealHeldPage({ id, visibleRowCount, totalRowCount }: RenderableSessionSection) {
    if (visibleRowCount >= totalRowCount) {
      return false;
    }
    this.setVisibleSessionLimit(
      id,
      Math.min(totalRowCount, visibleRowCount + SIDEBAR_SESSION_PAGE_SIZE),
    );
    return true;
  }

  private async readSidebarPages(
    window?: typeof this.sessionProjection.groupWindow,
    recover = false,
  ): Promise<void> {
    if (this.sessionData.sessionsLoading) {
      return;
    }
    const sessions = this.context.sessions;
    const scope = sessions.captureConnectionScope();
    if (!scope) {
      return;
    }
    const query = () => JSON.stringify(this.sessionData.sessionListQuery(this.expandedAgentId()));
    const initialQuery = query();
    const pageSize = this.sessionData.sessionListQuery(this.expandedAgentId()).limit;
    const canSkipWorkers = () => {
      let conversations = 0;
      let workers = false;
      for (const row of this.sessionData.sessionsResult?.sessions ?? []) {
        if (isSubagentSessionKey(row.key)) {
          workers = true;
        } else if (++conversations >= pageSize) {
          return false;
        }
      }
      return workers;
    };
    const mode = this.sidebarAgentsMode;
    const grouping = this.effectiveSessionsGrouping();
    const readRows = () => this.selectedAgentSessionRows(this.getSessionNavigationState());
    const groups = () => this.zonedVisibleSections(readRows()).sections;
    const previousKeys = window ? undefined : new Set(readRows().map((row) => row.key));
    if (window) {
      window.frozen = true;
      const limits = new Map(this.sessionData.visibleSessionLimits);
      for (const group of groups()) {
        if (!group.id.startsWith("catalog:")) {
          const count =
            group.renderHeader && this.collapsedSessionSections.has(group.id)
              ? group.visibleLimit
              : group.visibleRowCount;
          limits.set(sidebarSessionPagination(grouping, group.id).key, count);
        }
      }
      this.sessionData.visibleSessionLimits = limits;
    }
    for (;;) {
      const requested = window && groups().find((group) => window.readers.has(group.id));
      if (window && !requested) {
        return;
      }
      const continuation =
        !this.sessionData.sidebarContinuationBlocked &&
        (this.sessionData.sidebarContinuationSnapshot !== undefined ||
          (window !== undefined && canSkipWorkers()));
      const previousSnapshot = continuation
        ? this.sessionData.sidebarContinuationSnapshot
        : undefined;
      const previous = continuation ? previousSnapshot?.result : this.sessionData.sessionsResult;
      const previousPage = previousSnapshot?.pagination ?? previous;
      const offset = previousPage?.nextOffset ?? previous?.sessions.length;
      if (continuation) {
        await this.sessionData.loadMoreSidebarGroup();
      } else {
        await this.sessionData.loadMoreSidebarSessions();
      }
      if (
        this.context.sessions !== sessions ||
        this.sidebarAgentsMode !== mode ||
        this.effectiveSessionsGrouping() !== grouping ||
        !sessions.isConnectionScopeCurrent(scope) ||
        query() !== initialQuery ||
        (window && this.sessionProjection.groupWindow !== window)
      ) {
        return;
      }
      if (continuation && this.sessionData.sidebarContinuationBlocked) {
        continue;
      }
      const snapshot = continuation ? this.sessionData.sidebarContinuationSnapshot : undefined;
      const result = continuation ? snapshot?.result : this.sessionData.sessionsResult;
      const page = snapshot?.pagination ?? result;
      const more =
        page?.hasMore &&
        page.nextOffset !== null &&
        (page.nextOffset ?? result?.sessions.length) !== offset;
      if (window) {
        for (const group of groups()) {
          if (window.readers.has(group.id) && this.revealHeldPage(group)) {
            window.readers.delete(group.id);
          }
        }
        if (!more || snapshot?.error || !window.readers.size) {
          return;
        }
      } else if (!more || (!recover && readRows().some((row) => !previousKeys?.has(row.key)))) {
        break;
      }
    }
    if (!recover) {
      for (const group of groups()) {
        this.setVisibleSessionLimit(group.id, group.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
      }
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
                {/* Every panel header sits above the scroller so it stays pinned, keeps
                  one geometry across views, and the scroll fade starts below it. */}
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
