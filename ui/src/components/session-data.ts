import type {
  SessionCatalog,
  SessionCatalogProfileRelation,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { isSessionRouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { readPresenceEntries, type PresencePayload } from "../app/user-profile.ts";
import type { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { isGatewayAvailable } from "../lib/gateway-availability.ts";
import { projectPresencePayload } from "../lib/presence-users.ts";
import type { CatalogSessionContinuedDetail } from "../lib/sessions/catalog-key.ts";
import {
  CHILD_SESSION_ROSTER_PAGE_SIZE,
  childSessionArchiveFilter,
  childSessionListQuery,
} from "../lib/sessions/child-session-data.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import type { SessionListScope } from "../lib/sessions/session-types.ts";
import {
  discardEmptyChildSessionSnapshot,
  applySidebarChildSessionSnapshot,
  finishSidebarChildSessionLoad,
  type SidebarChildSessionQuery,
  type SidebarChildSessionScope,
  retireStaleChildSessionRows,
  retrySidebarChildSessions,
  scheduleSidebarChildSessions,
} from "./app-sidebar-child-session-data.ts";
import {
  SessionCatalogLiveState,
  sessionCatalogListClient,
} from "./app-sidebar-session-catalog-live.ts";
import {
  sessionCatalogHostKey,
  type SidebarSessionMutationScope,
} from "./app-sidebar-session-types.ts";
import { createPanelRefreshStatus, type PanelRefreshStatus } from "./panel-refresh-status-state.ts";
import {
  selectSessionCatalogProfileRelation,
  applySessionCatalogContinuation,
  archiveSessionCatalog as archiveSessionCatalogData,
  importSessionCatalog as importSessionCatalogData,
  applySessionCatalogHostEvent as applySessionCatalogHostEventToData,
  invalidateSessionCatalogs as invalidateSessionCatalogData,
  loadMoreSessionCatalog as loadMoreSessionCatalogData,
  refreshSessionCatalogs as refreshSessionCatalogData,
  resetSessionCatalogConnection,
  retireSessionCatalogData,
  resolveSessionCatalogAgentId,
  scheduleSessionCatalogRefresh,
  type SessionCatalogDataOwner,
  type SessionDataInputs,
  updateSessionCatalogData,
} from "./session-data-catalog.ts";
import {
  type SidebarContinuation,
  hasSidebarListFilter,
  loadSidebarPagination,
  publishScopedSessionError,
  publishSidebarSessionList,
  scheduleFilteredSidebarSessions,
  sidebarSessionListQuery,
  subscribeFilteredSidebarSessions,
  subscribeSidebarAgentSessionCaches,
  subscribeSessionDataGatewayEvents,
  subscribeSessionCatalogBrowserEvents,
} from "./session-data-events.ts";
import { SessionLineageOwner } from "./session-lineage.ts";
import { SessionMutationOwner } from "./session-mutation-scope.ts";
import { sessionOwnerIdentity } from "./session-owner-filter.ts";
import { SidebarOwnerSessionCounts } from "./sidebar-owner-session-counts.ts";

const chipUnreadQuery = {
  source: "agent-roster",
  rowMode: "sidebar",
  unreadAgentsOnly: true,
  excludeDock: true,
  backgroundOnly: true,
} satisfies SessionListScope;

export class SessionDataOwner implements SessionCatalogDataOwner {
  private catalogSnapshot: SessionCatalog[] = [];
  get sessionCatalogs() {
    return this.catalogSnapshot;
  }
  set sessionCatalogs(catalogs: SessionCatalog[]) {
    this.sessionCatalogLive.pendingReplays.retireExcept(catalogs);
    this.catalogSnapshot = catalogs;
  }
  pendingCatalogArchives: ReadonlySet<string> = new Set();
  sessionCatalogRefreshStatus: PanelRefreshStatus = createPanelRefreshStatus();
  loadingMoreSessionCatalogIds: ReadonlySet<string> = new Set();
  visibleSessionLimits: ReadonlyMap<string, number> = new Map();
  sessionsResult: SessionsListResult | null = null;
  sidebarContinuation?: SidebarContinuation;

  sessionsAgentId: string | null = null;
  sessionsLoading = false;
  sessionsStartupPending = false;
  childSessionRowsByParent: Readonly<Record<string, readonly GatewaySessionRow[]>> = {};
  /**
   * Last accepted Involving me child rows per parent. Lineage never writes here,
   * and rows survive filter flips and failed refreshes until the next accepted
   * filtered result (including an empty one) replaces them.
   */
  involvedChildRowsByParent: Readonly<Record<string, readonly GatewaySessionRow[]>> = {};
  loadedChildSessionKeys: ReadonlySet<string> = new Set();
  childSessionErrorsByParent: ReadonlyMap<string, string> = new Map();
  loadingChildSessionKeys: ReadonlySet<string> = new Set();
  activeSessionLineageRoot: GatewaySessionRow | null = null;
  activeSessionLineageSelectedRow: GatewaySessionRow | null = null;
  sessionMutationError: string | null = null;
  primarySessionListError: string | null = null;

  get sessionListError(): string | null {
    return this.primarySessionListError ?? this.sidebarContinuation?.error ?? null;
  }
  presencePayload: PresencePayload | undefined;
  presenceInstanceId?: string;
  readonly ownerCounts = new SidebarOwnerSessionCounts(() => this.requestSessionDataUpdate());

  sessionResultsByAgent: Record<string, SessionsListResult> = {};

  get chipUnreadAgentIds(): readonly string[] | undefined {
    const { sessions } = this.context;
    return this.stopChipUnread && sessions.captureConnectionScope()
      ? sessions.listSnapshot(chipUnreadQuery).result?.unreadAgentIds
      : undefined;
  }

  private stopSources: (() => void) | undefined;
  private stopRoster: (() => void) | undefined;
  private stopChipUnread: (() => void) | undefined;
  roster: ReturnType<typeof rosterActivityStore> | undefined;
  private readRoster?: typeof rosterActivityStore;
  private loadingRoster?: Promise<void> | "failed";
  get rosterLoadFailed() {
    return this.loadingRoster === "failed";
  }

  get rosterSnapshot() {
    return this.roster?.snapshot;
  }

  private loadRoster(): Promise<void> {
    if (this.loadingRoster && this.loadingRoster !== "failed") {
      return this.loadingRoster;
    }
    const loading = retryControlUiImport(
      () => import("../lib/agents/roster-activity-store.ts"),
    ).then(
      ({ rosterActivityStore }) => {
        if (this.loadingRoster !== loading) {
          return;
        }
        this.readRoster = rosterActivityStore;
        this.synchronize();
      },
      () => {
        if (this.loadingRoster === loading) {
          this.loadingRoster = "failed";
          this.requestSessionDataUpdate();
        }
      },
    );
    this.loadingRoster = loading;
    return loading;
  }

  private renderFrame: number | undefined;
  private active = false;
  private presentationScope: readonly unknown[];
  readonly sessionCatalogLive = new SessionCatalogLiveState();
  sessionScopeGeneration = 0;
  private catalogViewer?: {
    recoveryScope: string | undefined;
    presentation: number;
    profile: string | null | undefined;
    account: string | null | undefined;
  };
  private catalogRelationKey: string | undefined;
  get sessionCatalogProfileRelation(): SessionCatalogProfileRelation | undefined {
    return selectSessionCatalogProfileRelation(
      this.sessionCatalogLive.supportsProfileRelation,
      this.inputs.sidebarSessionOwnerFilter(),
      sessionOwnerIdentity(this.context.gateway).profileId,
    );
  }
  sessionCatalogAgentId: string | null = null;
  sessionCatalogRevision = 0;
  readonly sessionCatalogPageDepths = new Map<string, number>();
  private sessionScopeAgentId: string | null = null;
  private agentSelectionSource: ApplicationContext["agentSelection"] | undefined;
  private agentSelectionIntentRevision: number | undefined;
  private sessionsSource: SessionCapability | null = null;
  private observedCanonicalListError: string | null | undefined;
  private sessionListScopeKey: string | null = null;
  private unsubscribeFilteredSessions: (() => void) | null = null;
  childSessionScope: SidebarChildSessionScope = { pendingParents: new Set() };
  private childSessionCanonicalListRevision: number | null = null;
  readonly childSessionQueries = new Map<string, SidebarChildSessionQuery>();
  private gatewaySource: ApplicationContext["gateway"] | null = null;
  private gatewayConnectionRevision = 0;
  private gatewayClient: GatewayBrowserClient | null = null;
  private gatewayConnected = false;
  private gatewayAvailable = false;
  private readonly mutations = new SessionMutationOwner();
  private readonly lineage = new SessionLineageOwner(
    this,
    () => ({ routeId: this.inputs.activeRouteId, key: this.inputs.getRouteSessionKey() }),
    () => this.childSessionScope,
  );

  constructor(
    readonly inputs: SessionDataInputs,
    private readonly notify: () => void,
  ) {
    this.presentationScope = this.readPresentationScope();
  }

  private connectSources(): () => void {
    const { gateway, sessions, agents, agentSelection } = this.context;
    const onGateway = () => {
      this.synchronizeGateway(gateway);
      this.requestSessionDataUpdate();
    };
    const onSessions = () => {
      this.synchronizeSessions(sessions);
      if (this.sidebarContinuation && hasSidebarListFilter(this.inputs)) {
        this.sidebarContinuation.publish();
      }
      this.requestSessionDataUpdate();
    };
    const stops = [gateway.subscribe(onGateway)];
    onGateway();
    stops.push(sessions.subscribe(onSessions));
    if (sessions !== this.sessionsSource) {
      onSessions();
    }
    stops.push(
      sessions.subscribeCreated((key) => this.inputs.promoteCreatedSession(key)),
      subscribeSessionDataGatewayEvents(gateway, this),
      subscribeSidebarAgentSessionCaches(agents, this, this.requestSessionDataUpdate),
      agentSelection.subscribe(() => this.synchronizeSessionScope()),
      subscribeSessionCatalogBrowserEvents((event) => {
        const { detail } = event as CustomEvent<CatalogSessionContinuedDetail>;
        applySessionCatalogContinuation(this, detail);
      }, this.handleSessionCatalogPageActivation),
    );
    this.synchronizeSessionScope();
    return () => stops.forEach((stop) => stop());
  }

  get context(): ApplicationContext {
    return this.inputs.sessionDataContext;
  }

  get isSessionDataHostConnected(): boolean {
    return this.inputs.isConnected;
  }

  get sessionLineageVisible(): boolean {
    return (
      this.inputs.navigationVisible &&
      this.inputs.navigationView === "sessions" &&
      !this.inputs.contextualSidebar
    );
  }

  get sessionsStartingUp(): boolean {
    return this.sessionsStartupPending || this.sessionCatalogLive.startupPending;
  }

  get sessionCatalogRowsVisible(): boolean {
    return this.inputs.sessionCatalogRowsVisible;
  }

  expandedAgentId = (): string => this.inputs.expandedAgentId();

  sessionCatalogIdsWithoutVisibleRows = (): readonly string[] =>
    this.inputs.sessionCatalogIdsWithoutVisibleRows();

  readonly requestSessionDataUpdate = () => {
    const roster = this.roster?.snapshot;
    if (roster) {
      publishSidebarSessionList(this, { ...roster, agentId: null });
    }
    if (!this.active) {
      return;
    }
    this.context.unreadBadge?.report(this.inputs);
    if (!this.inputs.navigationVisible || this.renderFrame !== undefined) {
      return;
    }
    const publish = () => {
      this.synchronizePresentedSessions();
      this.renderFrame = undefined;
      if (this.inputs.navigationVisible && this.inputs.shouldPublishSessionData()) {
        this.notify();
      }
    };
    if (document.visibilityState === "hidden" || typeof requestAnimationFrame !== "function") {
      publish();
    } else {
      this.renderFrame = requestAnimationFrame(publish);
    }
  };

  publishPresence(payload: unknown): void {
    const presence = readPresenceEntries(payload);
    const next = presence ? { presence } : undefined;
    const previous = this.presencePayload;
    this.presencePayload = next;
    this.synchronizeOwnerSessionCounts();
    if (!this.inputs.samePresence(previous, next)) {
      this.requestSessionDataUpdate();
    }
  }

  sessionListQuery = (agentId: string) => sidebarSessionListQuery(this.inputs, agentId);

  resultForAgent(agentId: string): SessionsListResult | null {
    const selected = normalizeAgentId(agentId);
    return this.sessionsAgentId === null || selected === normalizeAgentId(this.sessionsAgentId)
      ? this.sessionsResult
      : (this.sessionResultsByAgent[selected] ?? null);
  }

  connect(): () => void {
    this.disconnect(true);
    this.stopSources = this.connectSources();
    this.active = true;
    this.synchronize();
    this.synchronizePresentedSessions();
    if (this.inputs.navigationVisible && this.inputs.shouldPublishSessionData()) {
      this.notify();
    }
    return () => this.disconnect();
  }

  synchronize(): void {
    if (!this.active) {
      return;
    }
    this.synchronizeOwnerSessionCounts();
    const showRoster =
      this.inputs.sidebarAgentsMode === "roster" &&
      (this.sessionLineageVisible || this.context.unreadBadge?.active);
    if (!showRoster) {
      this.loadingRoster = undefined;
    } else if (!this.readRoster && !this.loadingRoster) {
      void this.loadRoster();
    }
    const roster = showRoster ? this.readRoster?.(this.context) : undefined;
    roster?.setInvolvingMe(this.inputs.sidebarSessionOwnerFilter().involvingMe);
    if (roster !== this.roster) {
      this.sidebarContinuation?.dispose();
      this.stopRoster?.();
      if (this.inputs.sidebarAgentsMode !== "roster" || roster) {
        this.roster?.setInvolvingMe(false);
      }
      this.roster = roster;
      this.stopRoster = roster?.subscribe(this.requestSessionDataUpdate);
      this.updateSessions(this.context.sessions);
      this.requestSessionDataUpdate();
      void this.scheduleSidebarSessions();
    }
    this.sidebarContinuation?.synchronize();
    const chipUnread =
      this.inputs.sidebarAgentsMode === "chip" &&
      this.inputs.navigationVisible &&
      !hasSidebarListFilter(this.inputs) &&
      (this.context.agents.state.agentsList?.agents.length ?? 0) > 1;
    if (chipUnread !== Boolean(this.stopChipUnread)) {
      this.stopChipUnread?.();
      this.stopChipUnread = undefined;
      if (chipUnread) {
        const { sessions } = this.context;
        let previous = sessions.listSnapshot(chipUnreadQuery).result?.unreadAgentIds;
        this.stopChipUnread = sessions.subscribeList(chipUnreadQuery, ({ result }) => {
          const ids = result?.unreadAgentIds;
          if (
            ids === previous ||
            (ids &&
              previous &&
              ids.length === previous.length &&
              ids.every((id, i) => id === previous?.[i]))
          ) {
            return;
          }
          previous = ids;
          this.requestSessionDataUpdate();
        });
        void sessions.refreshList(chipUnreadQuery);
      }
    }
    this.lineage.synchronize();
    const scope = this.readPresentationScope();
    if (scope.some((value, index) => value !== this.presentationScope[index])) {
      this.presentationScope = scope;
      this.inputs.shouldPublishSessionData();
    }
  }

  private readPresentationScope(): readonly unknown[] {
    return [
      this.inputs.navigationVisible,
      this.inputs.navigationView,
      Boolean(this.inputs.contextualSidebar),
      this.inputs.sidebarAgentsMode,
      this.inputs.connected,
      this.sessionListScopeKey,
    ];
  }

  refreshPresentation(): void {
    if (this.active && this.inputs.isConnected) {
      this.synchronizeSessionScope();
      this.lineage.synchronize();
      this.synchronizePresentedSessions();
    }
  }

  private synchronizePresentedSessions(): void {
    updateSessionCatalogData(this);
    if (!this.sessionLineageVisible) {
      return;
    }
    if (isSessionRouteId(this.inputs.activeRouteId)) {
      void this.loadActiveSessionLineage(this.inputs.getRouteSessionKey());
    }
    this.movedParents.clear();
    scheduleSidebarChildSessions(this, () => this.inputs.childSessionParents(this.movedParents));
  }

  disconnect(retainOwner = false): void {
    this.active = false;
    if (this.renderFrame !== undefined) {
      cancelAnimationFrame(this.renderFrame);
      this.renderFrame = undefined;
    }
    this.stopSources?.();
    this.stopSources = undefined;
    this.stopRoster?.();
    this.stopRoster = undefined;
    this.stopChipUnread?.();
    this.stopChipUnread = undefined;
    this.roster?.setInvolvingMe(false);
    this.roster = undefined;
    this.loadingRoster = undefined;
    if (retainOwner) {
      return;
    }
    this.ownerCounts.dispose();
    this.sidebarContinuation?.dispose();
    this.resetChildSessionState();
    this.involvedChildRowsByParent = {};
    this.retireFilteredSessions();
    this.sessionsSource = null;
    this.inputs.dismissTransientMenus();
    this.invalidateSessionMutations();
    this.mutations.disconnectDrafts();
    this.gatewaySource = null;
    this.gatewayClient = null;
    this.gatewayConnected = false;
    this.gatewayAvailable = false;
    this.agentSelectionSource = undefined;
    this.agentSelectionIntentRevision = undefined;
    this.sessionsLoading = false;
    retireSessionCatalogData(this);
    this.lineage.disconnect();
  }

  sessionCatalogGatewayClient(): GatewayBrowserClient | null {
    return sessionCatalogListClient(this.context.gateway.snapshot, this.inputs.connected);
  }

  private synchronizeOwnerSessionCounts(): void {
    const visible =
      this.inputs.navigationVisible &&
      !this.inputs.navigationCollapsed &&
      this.inputs.navigationView === "online";
    if (visible) {
      this.context.gateway.requestPresence?.();
    }
    const hasProfiles =
      visible &&
      projectPresencePayload(this.presencePayload).users.some(
        (user) => user.identity?.type === "profile",
      );
    this.ownerCounts.synchronize(
      this.inputs.connected && hasProfiles ? this.context.sessions : undefined,
      this.context.gateway.snapshot.selfUser?.id ?? null,
      this.context.connectionBootstrap,
    );
  }

  synchronizeSessionScope(): void {
    const context = this.context;
    const selection = context.agentSelection;
    const foreground =
      selection === this.agentSelectionSource &&
      selection.intentRevision !== this.agentSelectionIntentRevision;
    this.agentSelectionSource = selection;
    this.agentSelectionIntentRevision = selection.intentRevision;
    const nextAgentId = normalizeAgentId(this.inputs.expandedAgentId());
    const nextCatalogAgentId =
      resolveSessionCatalogAgentId(this) ??
      (context.gateway.snapshot.phase !== "connected" ? this.sessionCatalogAgentId : null);
    const { gateway } = context;
    let viewerChanged = false;
    if (gateway.snapshot.phase === "connected") {
      const previous = this.catalogViewer;
      const { key } = gatewayPresentationScope(gateway);
      const { client, hello } = gateway.snapshot;
      const recoveryScope = client?.offlineRecoveryRetired ? undefined : hello?.auth?.recoveryScope;
      const profile = hello?.auth?.profileActivityViewerId;
      const retainedAbsence =
        previous?.account === null &&
        previous.presentation === key &&
        previous.profile === profile &&
        gateway.snapshot.selfUser === undefined;
      const account =
        gateway.snapshot.selfUser === null || retainedAbsence
          ? null
          : sessionOwnerIdentity(gateway).account;
      const firstHydration = previous?.account === undefined && typeof account === "string";
      viewerChanged =
        previous?.presentation !== key ||
        previous.recoveryScope !== recoveryScope ||
        previous.profile !== profile ||
        (previous.account !== account && !firstHydration);
      this.catalogViewer = { recoveryScope, presentation: key, profile, account };
    }
    const relationKey =
      gateway.snapshot.phase === "connected"
        ? JSON.stringify(this.sessionCatalogProfileRelation)
        : this.catalogRelationKey;
    const relationChanged = relationKey !== this.catalogRelationKey;
    if (
      !viewerChanged &&
      !relationChanged &&
      nextAgentId === this.sessionScopeAgentId &&
      nextCatalogAgentId === this.sessionCatalogAgentId
    ) {
      return;
    }

    const previousAgentId = this.sessionScopeAgentId;
    const previousCatalogAgentId = this.sessionCatalogAgentId;
    const agentChanged = previousAgentId !== null && previousAgentId !== nextAgentId;
    const catalogAgentChanged =
      previousCatalogAgentId !== null && previousCatalogAgentId !== nextCatalogAgentId;
    const ownsCurrentCanonicalList =
      !hasSidebarListFilter(this.inputs) &&
      this.sessionsAgentId !== null &&
      normalizeAgentId(this.sessionsAgentId) === nextAgentId &&
      this.sessionsResult === context.sessions.presentation.result;

    this.catalogRelationKey = relationKey;
    this.sessionScopeAgentId = nextAgentId;
    this.sessionCatalogAgentId = nextCatalogAgentId;
    retireSessionCatalogData(this);
    this.sessionCatalogRevision += 1;
    this.sessionCatalogRefreshStatus = createPanelRefreshStatus();

    if (agentChanged || catalogAgentChanged || relationChanged || viewerChanged) {
      this.sessionCatalogs =
        relationChanged && !viewerChanged && !agentChanged && !catalogAgentChanged
          ? this.sessionCatalogs.map((catalog) =>
              catalog.capabilities.profileRelation ? { ...catalog, hosts: [] } : catalog,
            )
          : [];
      this.sessionCatalogPageDepths.clear();
    }
    if (agentChanged && !ownsCurrentCanonicalList) {
      this.clearSessionCache();
    }
    this.bindSessionList();
    this.requestSessionDataUpdate();

    if (
      agentChanged &&
      this.inputs.sidebarAgentsMode !== "roster" &&
      context.gateway.snapshot.phase === "connected" &&
      hasSidebarListFilter(this.inputs)
    ) {
      void (foreground ? this.refreshSidebarSessions() : this.scheduleSidebarSessions());
    }
  }

  handleSessionCatalogHostEvent = applySessionCatalogHostEventToData.bind(null, this);

  private readonly handleSessionCatalogPageActivation = () => scheduleSessionCatalogRefresh(this);

  invalidateSessionCatalogs = invalidateSessionCatalogData.bind(null, this);

  archiveSessionCatalog = archiveSessionCatalogData.bind(null, this);

  importSessionCatalog = importSessionCatalogData.bind(null, this);

  refreshSessionCatalogs = (): Promise<void> => refreshSessionCatalogData(this);

  loadMoreSessionCatalog = (catalogId: string): Promise<void> =>
    loadMoreSessionCatalogData(this, catalogId);

  private resetChildSessionState(preserveOperatorContext = false): void {
    for (const query of this.childSessionQueries.values()) {
      query.observation?.dispose();
    }
    this.childSessionQueries.clear();
    this.childSessionScope.cancelQueued?.();
    this.childSessionScope = { pendingParents: new Set() };
    this.loadedChildSessionKeys = new Set();
    this.loadingChildSessionKeys = new Set();
    this.childSessionErrorsByParent = new Map();
    if (!preserveOperatorContext) {
      this.childSessionRowsByParent = {};
      this.activeSessionLineageRoot = null;
      this.activeSessionLineageSelectedRow = null;
    }
    this.lineage.reset(preserveOperatorContext);
  }

  readonly updateSessions = (sessions: SessionCapability) => {
    const snapshot = sessions.state;
    const listError = sessions.canonicalListError;
    const listErrorChanged = listError !== this.observedCanonicalListError;
    this.observedCanonicalListError = listError;
    if (sessions.presentation.resultCached) {
      return;
    }
    if (this.childSessionCanonicalListRevision !== sessions.canonicalListRevision) {
      this.childSessionCanonicalListRevision = sessions.canonicalListRevision;
      // Kept when nothing retires, so a list read leaves the sidebar tree's input unchanged.
      const loaded = [...this.loadedChildSessionKeys].filter((key) =>
        this.childSessionQueries.has(key),
      );
      if (loaded.length !== this.loadedChildSessionKeys.size) {
        this.loadedChildSessionKeys = new Set(loaded);
      }
      this.lineage.reset(true);
      this.requestSessionDataUpdate();
    }
    if (this.roster || hasSidebarListFilter(this.inputs)) {
      return;
    }
    const presentation = sessions.presentation;
    if (!sessions.presentation.result && this.sessionsResult) {
      this.clearSessionCache();
    }
    publishSidebarSessionList(this, { ...snapshot, ...presentation });
    if (listErrorChanged) {
      this.primarySessionListError = listError;
    }
    this.requestSessionDataUpdate();
  };

  private synchronizeSessions(sessions: SessionCapability): void {
    const sourceChanged = sessions !== this.sessionsSource;
    if (sourceChanged) {
      this.invalidateSessionMutations();
      this.mutations.retireDrafts();
      this.retireFilteredSessions();
      this.clearSessionCache();
      this.sessionsSource = sessions;
      this.observedCanonicalListError = undefined;
    }
    this.updateSessions(sessions);
    if (this.context.gateway.snapshot.phase === "connected") {
      if (sourceChanged && hasSidebarListFilter(this.inputs)) {
        void this.scheduleSidebarSessions();
      }
      void this.context.connectionBootstrap.run(sessions.groupsLoad, sessions.groupsLoad, {
        background: true,
      });
    }
  }

  private synchronizeGateway(gateway: ApplicationContext["gateway"]): void {
    this.lineage.synchronize();
    this.mutations.synchronizeDrafts(gateway);
    const client = gateway.snapshot.client;
    const connected = gateway.snapshot.phase === "connected";
    this.sidebarContinuation?.synchronize();
    const sessionSourceChanged =
      gateway !== this.gatewaySource ||
      gateway.connectionRevision !== this.gatewayConnectionRevision;
    const clientChanged = client !== this.gatewayClient;
    const sourceOrClientChanged = sessionSourceChanged || clientChanged;
    const connectionChanged = connected !== this.gatewayConnected;
    const available = isGatewayAvailable(gateway.snapshot);
    const becameAvailable = available && !this.gatewayAvailable;
    this.gatewayAvailable = available;
    if (!sourceOrClientChanged && !connectionChanged) {
      this.synchronizeSessionScope();
      this.synchronizeOwnerSessionCounts();
      const { awaitingGateway, error } = this.sessionCatalogRefreshStatus;
      const requesting = this.sessionCatalogLive.requestGeneration !== null;
      if (becameAvailable && (awaitingGateway || error !== null || requesting)) {
        scheduleSessionCatalogRefresh(this);
      }
      return;
    }
    this.invalidateSessionMutations();
    if (sourceOrClientChanged) {
      this.mutations.retireDrafts();
    }
    this.ownerCounts.dispose();
    this.resetChildSessionState(true);
    this.gatewaySource = gateway;
    this.gatewayConnectionRevision = gateway.connectionRevision;
    this.gatewayClient = client;
    this.gatewayConnected = connected;
    this.presenceInstanceId = client?.instanceId;
    if (!connected) {
      if (this.catalogViewer?.account === undefined && !this.catalogViewer?.profile) {
        this.sessionCatalogs = this.sessionCatalogs.filter((catalog) => {
          if (!catalog.shareRoute) {
            return true;
          }
          if (!this.catalogViewer?.recoveryScope) {
            for (const host of catalog.hosts) {
              this.sessionCatalogPageDepths.delete(sessionCatalogHostKey(catalog.id, host.hostId));
            }
          }
          return false;
        });
      }
      this.presencePayload = undefined;
    } else if (clientChanged || connectionChanged) {
      const presence = readPresenceEntries(gateway.snapshot.hello?.snapshot);
      this.presencePayload = presence ? { presence } : undefined;
    }
    this.requestSessionDataUpdate();
    if (sourceOrClientChanged) {
      if (sessionSourceChanged) {
        this.clearSessionCache();
      }
      resetSessionCatalogConnection(this);
    } else {
      retireSessionCatalogData(this);
    }
    if (connected && this.sessionsSource && hasSidebarListFilter(this.inputs)) {
      void this.scheduleSidebarSessions();
    }
  }

  private clearSessionCache(): void {
    this.sidebarContinuation?.dispose();
    this.childSessionCanonicalListRevision = null;
    this.sessionsResult = null;
    this.sessionsAgentId = null;
    this.sessionsStartupPending = false;
    this.sessionResultsByAgent = {};
    this.resetChildSessionState();
    this.involvedChildRowsByParent = {};
    this.visibleSessionLimits = new Map();
    this.requestSessionDataUpdate();
  }

  private retireFilteredSessions(): void {
    this.unsubscribeFilteredSessions?.();
    this.unsubscribeFilteredSessions = null;
    this.sessionListScopeKey = null;
  }

  private bindSessionList() {
    const sessions = this.context.sessions;
    if (this.inputs.sidebarAgentsMode === "roster") {
      this.retireFilteredSessions();
      return undefined;
    }
    const normalizedAgentId = normalizeAgentId(this.inputs.expandedAgentId());
    const query = this.sessionListQuery(normalizedAgentId);
    const scopeKey = JSON.stringify(query);
    if (this.sessionListScopeKey === scopeKey) {
      return query;
    }
    this.sidebarContinuation?.dispose();
    this.retireFilteredSessions();
    this.sessionListScopeKey = scopeKey;
    if (!hasSidebarListFilter(this.inputs)) {
      void loadSidebarPagination.peek()?.pageSidebarSessions(this, "restore");
      return query;
    }
    this.unsubscribeFilteredSessions = subscribeFilteredSidebarSessions(
      this,
      sessions,
      query,
      () =>
        this.sessionListScopeKey === scopeKey &&
        this.context.sessions === sessions &&
        this.inputs.sidebarSessionStatusFilter() === query.archivedFilter &&
        this.inputs.expandedAgentId() === query.agentId,
    );
    return query;
  }

  async refreshSidebarSessions(affectedAgentId?: string): Promise<void> {
    const previous = this.sidebarContinuation;
    const query = this.bindSessionList();
    if (!query) {
      if (this.roster) {
        return this.roster.refresh();
      }
      if (!this.active || !this.sessionLineageVisible) {
        return;
      }
      return this.loadRoster().then(() => this.roster?.refresh());
    }
    if (affectedAgentId !== undefined && normalizeAgentId(affectedAgentId) !== query.agentId) {
      return;
    }
    const { sessions } = this.context;
    const continuation = this.sidebarContinuation;
    await Promise.all([
      sessions.refreshList({ ...query, force: true }),
      continuation &&
        sessions.refreshList({ ...continuation.scope, force: continuation === previous }),
    ]);
  }

  wakeSidebarSessions = (): void =>
    this.inputs.sidebarAgentsMode === "roster"
      ? this.roster?.wake()
      : this.context.sessions.wakeList(this.sessionListQuery(this.inputs.expandedAgentId()));

  scheduleSidebarSessions(): Promise<void> {
    this.bindSessionList();
    return scheduleFilteredSidebarSessions(this, () => this.unsubscribeFilteredSessions);
  }

  retireStaleChildSessions(revalidating: ReadonlySet<string>): void {
    retireStaleChildSessionRows(
      this,
      this.lineage.routeKey,
      revalidating,
      this.childSessionQueries,
      this.finishChildSessionLoad,
    );
  }

  private readonly movedParents = new Set<string>();

  private currentChildQuery(parentKey: string) {
    const query = this.childSessionQueries.get(parentKey);
    return query &&
      Boolean(query.scope.sidebarChildren) === this.movedParents.has(parentKey) &&
      query.scope.archivedFilter ===
        childSessionArchiveFilter(this.inputs.sidebarSessionStatusFilter())
      ? query
      : undefined;
  }

  needsChildSessionLoad(parentKey: string): boolean {
    return !this.currentChildQuery(parentKey) && !this.childSessionErrorsByParent.has(parentKey);
  }

  async loadChildSessions(parentKey: string, retry = false): Promise<void> {
    const sessions = this.context.sessions;
    if (
      !this.inputs.isConnected ||
      !sessions.captureConnectionScope() ||
      !parentKey ||
      this.childSessionErrorsByParent.has(parentKey)
    ) {
      return;
    }
    const existing = this.currentChildQuery(parentKey);
    if (existing) {
      await existing.refresh;
      await existing.hydration;
      return;
    }
    // The owner filter resets all child queries when involvingMe flips, so one
    // query scope per parent follows the sidebar filter.
    const involvingMe = this.inputs.sidebarSessionOwnerFilter().involvingMe || undefined;
    const archivedFilter = childSessionArchiveFilter(this.inputs.sidebarSessionStatusFilter());
    const sidebarChildren = this.movedParents.has(parentKey) || undefined;
    const scope = {
      ...(sidebarChildren ? { sidebarChildren } : {}),
      ...childSessionListQuery(parentKey, CHILD_SESSION_ROSTER_PAGE_SIZE),
      ...(archivedFilter ? { archivedFilter } : {}),
      source: "sidebar" as const,
      ...(involvingMe ? { involvingMe } : {}),
    };
    this.childSessionQueries.get(parentKey)?.observation?.dispose();
    const query: SidebarChildSessionQuery = { scope };
    this.childSessionQueries.set(parentKey, query);
    const isCurrent = () =>
      this.inputs.isConnected &&
      sessions === this.context.sessions &&
      this.childSessionQueries.get(parentKey) === query;
    query.observation = sessions.observeList(
      scope,
      applySidebarChildSessionSnapshot.bind(null, {
        owner: this,
        sessions,
        parentKey,
        query,
        retry,
        isCurrent,
        captureChildRead: () => this.lineage.captureChildRead(scope),
        selectedKey: () => this.lineage.routeKey,
        finishLoad: () => this.finishChildSessionLoad(parentKey),
      }),
    );
    if (!isCurrent()) {
      query.observation.dispose();
      return;
    }
    query.refresh = sessions
      .refreshList(scope)
      .catch(() => undefined)
      .finally(() => {
        query.refresh = undefined;
        if (isCurrent()) {
          this.requestSessionDataUpdate();
        }
      });
    await query.refresh;
    await query.hydration;
  }

  private readonly finishChildSessionLoad = finishSidebarChildSessionLoad.bind(
    null,
    this,
    this.childSessionQueries,
  );

  loadActiveSessionLineage = this.lineage.load.bind(this.lineage);

  setVisibleSessionLimit(sectionId: string, limit: number): void {
    this.visibleSessionLimits = new Map(this.visibleSessionLimits).set(sectionId, limit);
    this.requestSessionDataUpdate();
  }

  dismissSessionListError = (): void => {
    this.primarySessionListError = null;
    if (this.sidebarContinuation) {
      this.sidebarContinuation.error = null;
    }
    this.requestSessionDataUpdate();
  };

  resetSessionList(): void {
    this.sidebarContinuation?.dispose();
    this.retireFilteredSessions();
    this.sessionsLoading = false;
    this.visibleSessionLimits = new Map();
    this.resetChildSessionState();
    this.sessionResultsByAgent = {};
    if (!hasSidebarListFilter(this.inputs)) {
      const presentation = this.context.sessions.presentation;
      this.sessionsResult = presentation.resultCached ? null : presentation.result;
      this.sessionsAgentId = presentation.resultCached ? null : presentation.agentId;
    } else {
      this.bindSessionList();
    }
    this.requestSessionDataUpdate();
  }

  discardEmptyChildSessionSnapshot = discardEmptyChildSessionSnapshot.bind(null, this);

  retryChildSessions = retrySidebarChildSessions.bind(null, this, this.finishChildSessionLoad);

  private invalidateSessionMutations(): void {
    this.mutations.retireScope();
    this.sessionMutationError = null;
    this.requestSessionDataUpdate();
  }

  get sessionDraftSignal(): AbortSignal {
    return this.mutations.draftSignal;
  }

  beginSessionMutation(allowDeferred = false): SidebarSessionMutationScope | null {
    const scope = this.mutations.capture(this.context, {
      allowDeferred,
      selectedAgentId: this.inputs.selectedAgentIdForSessions(),
    });
    if (scope) {
      this.sessionMutationError = null;
    }
    return scope;
  }

  isSessionMutationScopeCurrent(scope: SidebarSessionMutationScope): boolean {
    return this.mutations.isCurrent(this.context, scope);
  }

  publishSessionMutationError = publishScopedSessionError.bind(null, this);
}
