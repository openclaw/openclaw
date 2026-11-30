import type { JSX } from "@solidjs/web";
import { createMemo, lazy, Match, onSettled, Show, Switch } from "solid-js";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { isSessionRouteId } from "../app-route-paths.ts";
import { finishBootFrame } from "../app/boot-composer.ts";
import type { NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import { beginNativeWindowDragFromTopInset } from "../app/native-window-drag.ts";
import {
  buildCatalogSessionKey,
  catalogSessionKeyFromSearch,
} from "../lib/sessions/catalog-key.ts";
import type { CatalogProjectGrouping } from "../lib/sessions/catalog-project-grouping.ts";
import { sidebarReturnSection } from "../lib/sessions/grouping.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { SidebarPluginSection } from "./app-sidebar-pages.tsx";
import {
  SidebarAutomationsHeader,
  SidebarCustomizeHeader,
  SidebarOnlineHeader,
  SidebarPageHeader,
  SidebarPluginSectionHeader,
} from "./app-sidebar-panel-headers.tsx";
import "./sidebar-attention.tsx";
import "./tooltip.ts";
import { renderSidebarRail } from "./app-sidebar-rail.tsx";
import type { SessionCatalogGroupsRenderer } from "./app-sidebar-session-catalog-render.tsx";
import "../styles/sidebar-reorder.css";
import "../styles/app-sidebar.css";
import "../styles/sidebar-rail.css";
import "../styles/sidebar-pinned-agents.css";
import "../styles/sidebar-agent-roster.css";
import { renderSessionListToolbar } from "./app-sidebar-session-filter-summary.tsx";
import { renderSessionList as SessionList } from "./app-sidebar-session-list-render.tsx";
import type {
  SidebarNarrationSyncInput,
  SidebarNarration,
} from "./app-sidebar-session-narration.ts";
import { AppSidebarSessionNavigationElement } from "./app-sidebar-session-navigation.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import {
  loadStoredSidebarCatalogGrouping,
  SIDEBAR_SESSION_PAGE_SIZE,
  sidebarNarrationPayload,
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

  personalPinReturnsToOther(key: string): boolean {
    // Use the roots before personal pins are lifted out. Home and catalog-only rows aren't in Other.
    const row = this.selectedAgentSessionRows(this.getSessionNavigationState()).find(
      (session) => session.key === key,
    );
    return (
      row !== undefined &&
      sidebarReturnSection(row, this.effectiveSessionsGrouping(), true) === "ungrouped"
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
    this.sessionOrganizer.collapsedSessionSections = new Set(model.collapsedSections);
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

  // Token suppression and schema validation stay behind the live-activity boundary.
  narration: SidebarNarration | null = null;
  private narrationLoad: Promise<SidebarNarration | null> | null = null;
  private readonly firstNarrationEvents: Array<
    (narration: SidebarNarration, input: SidebarNarrationSyncInput) => void
  > = [];

  handleNarrationEvent(event: GatewayEventFrame): void {
    if (this.narration) {
      this.narration.handleEvent(event);
      return;
    }
    if (!this.narrationLoad || document.hidden) {
      return;
    }
    const payload = sidebarNarrationPayload(event);
    const sessionKey = payload?.sessionKey;
    const runId = payload?.runId;
    if (typeof sessionKey !== "string" || typeof runId !== "string") {
      return;
    }
    const input = this.narrationSyncInput();
    const sessions = this.context.sessions;
    const scope = sessions.captureConnectionScope();
    const row = input.rows.find(
      (r) => r.hasActiveRun && areUiSessionKeysEquivalent(r.key, sessionKey),
    );
    if (!scope || !row || (row.activeRunIds?.length && !row.activeRunIds.includes(runId))) {
      return;
    }
    const { key, startedAt } = row;
    const { agentId } = input;
    // Keep only a short ordered tail during the first import, never a session event history.
    if (this.firstNarrationEvents.length === 32) {
      this.firstNarrationEvents.shift();
    }
    this.firstNarrationEvents.push((narration, current) => {
      if (
        current.source === sessions &&
        current.agentId === agentId &&
        sessions.isConnectionScopeCurrent(scope) &&
        current.rows.some(
          (r) =>
            r.key === key &&
            r.hasActiveRun &&
            (r.activeRunIds?.length ? r.activeRunIds.includes(runId) : r.startedAt === startedAt),
        )
      ) {
        narration.handleEvent(event);
      }
    });
  }

  loadNarration(): SidebarNarration | Promise<SidebarNarration | null> {
    return (
      this.narration ??
      (this.narrationLoad ??= import("./app-sidebar-session-narration.ts")
        .then((module) => {
          const narration = module.createSidebarNarration();
          if (this.isConnected) {
            const input = this.narrationSyncInput();
            narration.sync(input);
            for (const replay of this.firstNarrationEvents) {
              replay(narration, input);
            }
          }
          this.firstNarrationEvents.length = 0;
          return (this.narration = narration);
        })
        .catch(() => {
          // Optional row decoration degrades until the next live-activity activation.
          this.narrationLoad = null;
          this.firstNarrationEvents.length = 0;
          return null;
        }))
    );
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
      } = await import("./app-sidebar-session-catalog-render.tsx");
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
    this.firstNarrationEvents.length = 0;
    this.narration?.disconnect();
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

  narrationSyncInput(): SidebarNarrationSyncInput {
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
        return;
      }
    }
    this.catalogRenderer?.revealSidebarCatalogSelection(this, this.sidebarSessionCatalogs());
  }

  toggleSessionPin(session: SidebarRecentSession): void {
    this.sessionOrganizer.setPersonalSessionPin(
      session.key,
      !this.sessionOrganizer.isPersonalSessionPin(session.key),
    );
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

  async loadMoreSidebarSessions(): Promise<void> {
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
    const mode = this.sidebarAgentsMode;
    const grouping = this.effectiveSessionsGrouping();
    const readRows = () => this.selectedAgentSessionRows(this.getSessionNavigationState());
    const previousKeys = new Set(readRows().map((row) => row.key));
    // Server pages include workers and scheduled/system sessions hidden by the
    // sidebar projection. One activation must get past a hidden-only page.
    for (;;) {
      const previous = this.sessionData.sessionsResult;
      const offset = previous?.nextOffset ?? previous?.sessions.length;
      await this.sessionData.loadMoreSidebarSessions();
      if (
        this.context.sessions !== sessions ||
        this.sidebarAgentsMode !== mode ||
        this.effectiveSessionsGrouping() !== grouping ||
        !sessions.isConnectionScopeCurrent(scope) ||
        query() !== initialQuery
      ) {
        return;
      }
      const result = this.sessionData.sessionsResult;
      if (
        !result?.hasMore ||
        (result.nextOffset ?? result.sessions.length) === offset ||
        readRows().some((row) => !previousKeys.has(row.key))
      ) {
        break;
      }
    }
    // Fresh rows must not land behind the section's local Show more cap.
    for (const section of this.zonedVisibleSections(readRows()).sections) {
      this.setVisibleSessionLimit(section.id, section.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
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
    const sections = createMemo(() => host().zonedVisibleSections(visibleSessions()).sections);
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
          empty={visibleSessions().length === 0}
          sections={sections()}
          nativeSessionsHaveMore={host().sessionData.sessionsResult?.hasMore === true}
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
              sections={sections()}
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
                <Switch fallback={toolbar}>
                  <Match when={this.navigationView === "automations"}>
                    <SidebarAutomationsHeader host={this} />
                  </Match>
                  <Match when={this.navigationView === "customize"}>
                    <SidebarCustomizeHeader host={this} />
                  </Match>
                  <Match when={this.navigationView === "online"}>
                    <SidebarOnlineHeader host={this} />
                  </Match>
                  <Match when={this.navigationView === "plugin"}>
                    <SidebarPluginSectionHeader host={this} />
                  </Match>
                  <Match when={this.navigationView === "sessions" && this.contextualSidebar}>
                    {(sidebar) => <SidebarPageHeader host={this} route={sidebar().key} />}
                  </Match>
                </Switch>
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
                          >
                            <Sessions />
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
