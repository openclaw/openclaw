import type {
  SessionCatalog,
  SessionCatalogProfileRelation,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { SidebarNavigationView } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import type { SessionCatalogLiveState } from "./app-sidebar-session-catalog-live.ts";
import { loadCatalogData } from "./app-sidebar-session-catalog-loader.ts";
import {
  preserveExpandedCatalogHost,
  sessionCatalogRequestError,
  isSessionCatalogSettled,
} from "./app-sidebar-session-catalogs.ts";
import type {
  SidebarSessionOwnerFilter,
  SidebarSessionStatusFilter,
  SidebarSavedPinTime,
} from "./app-sidebar-session-types.ts";
import {
  createPanelRefreshStatus,
  failPanelRefresh,
  type PanelRefreshStatus,
} from "./panel-refresh-status-state.ts";
import type { ContextualSidebar } from "./sidebar-context-state.ts";

export interface SessionDataInputs {
  readonly isConnected: boolean;
  readonly connected: boolean;
  readonly navigationVisible: boolean;
  readonly navigationCollapsed: boolean;
  readonly navigationView: SidebarNavigationView;
  readonly contextualSidebar?: ContextualSidebar;
  readonly sidebarAgentsMode: "chip" | "roster";
  readonly sessionsShowCron: boolean;
  readonly sessionsShowSystem: boolean;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  shouldPublishSessionData(): boolean;
  readonly activeRouteId?: string;
  readonly sessionCatalogRowsVisible: boolean;
  samePresence(previous: PresencePayload | undefined, next: PresencePayload | undefined): boolean;
  getRouteSessionKey(): string;
  childSessionParents(moved?: Set<string>): Set<string>;
  readonly sessionDataContext: ApplicationContext;
  dismissTransientMenus(): boolean;
  expandedAgentId(): string;
  promoteCreatedSession(sessionKey: string): void;
  selectedAgentIdForSessions(): string;
  sidebarSessionStatusFilter(): SidebarSessionStatusFilter;
  sidebarSessionOwnerFilter(): SidebarSessionOwnerFilter;
  sessionCatalogIdsWithoutVisibleRows(): readonly string[];
}

export class SessionCatalogConnection {
  runtime?: SessionCatalogLiveState;
  readonly discoveryPages: SessionCatalogLiveState["discoveryPages"] = new Map();
  #initialScope = {};
  importFailed = false;

  get refreshScope() {
    return this.runtime?.refreshScope ?? this.#initialScope;
  }

  get requestGeneration() {
    return this.runtime?.requestGeneration ?? null;
  }

  get timer() {
    return this.runtime?.timer ?? null;
  }

  clear() {
    this.#initialScope = {};
    this.importFailed = false;
    if (this.runtime) {
      this.runtime.clear();
    } else {
      this.discoveryPages.clear();
    }
  }
}

export interface SessionCatalogDataOwner {
  readonly context: ApplicationContext;
  readonly isSessionDataHostConnected: boolean;
  readonly sessionCatalogRowsVisible: boolean;
  readonly sessionCatalogProfileRelation?: SessionCatalogProfileRelation;
  sessionCatalogs: SessionCatalog[];
  sessionCatalogRefreshStatus: PanelRefreshStatus;
  loadingMoreSessionCatalogIds: ReadonlySet<string>;
  readonly sessionCatalogLive: SessionCatalogConnection;
  sessionCatalogAgentId: string | null;
  readonly sessionScopeGeneration: number;
  sessionCatalogRevision: number;
  readonly sessionCatalogPageDepths: Map<string, number>;
  sessionCatalogGatewayClient(): GatewayBrowserClient | null;
  synchronizeSessionScope(): void;
  requestSessionDataUpdate(): void;
  refreshSessionCatalogs(): Promise<void>;
  sessionCatalogIdsWithoutVisibleRows(): readonly string[];
}

interface SessionCatalogResetOwner extends SessionCatalogDataOwner {
  sessionScopeGeneration: number;
  pendingCatalogArchives: ReadonlySet<string>;
}

export function retireSessionCatalogData(owner: SessionCatalogResetOwner): void {
  owner.sessionScopeGeneration += 1;
  owner.pendingCatalogArchives = new Set();
  owner.loadingMoreSessionCatalogIds = new Set();
  owner.sessionCatalogLive.clear();
  withdrawFreshSessionCatalogs(owner);
}

export function withdrawFreshSessionCatalogs(
  owner: SessionCatalogDataOwner,
  error?: SessionCatalog["error"],
): void {
  owner.sessionCatalogs = owner.sessionCatalogs.map((catalog) =>
    catalog.requiresFreshList
      ? {
          ...catalog,
          pending: error ? undefined : true,
          ...(error ? { error } : {}),
          hosts: catalog.hosts.map((host) =>
            preserveExpandedCatalogHost(
              { ...host, pending: error ? undefined : true, ...(error ? { error } : {}) },
              undefined,
              true,
            ),
          ),
        }
      : catalog,
  );
  owner.requestSessionDataUpdate();
}

export function resetSessionCatalogConnection(owner: SessionCatalogResetOwner): void {
  retireSessionCatalogData(owner);
  owner.sessionCatalogRevision += 1;
  owner.sessionCatalogs = [];
  owner.sessionCatalogRefreshStatus = createPanelRefreshStatus();
  owner.sessionCatalogPageDepths.clear();
  owner.requestSessionDataUpdate();
}

export function areSessionCatalogsSettled(
  owner: Pick<
    SessionCatalogDataOwner,
    | "context"
    | "sessionCatalogs"
    | "sessionCatalogRefreshStatus"
    | "sessionCatalogLive"
    | "loadingMoreSessionCatalogIds"
  >,
  catalogs: readonly SessionCatalog[] = owner.sessionCatalogs,
): boolean {
  const status = owner.sessionCatalogRefreshStatus;
  return (
    !status.error &&
    (!canCallGatewayMethod(
      owner.context.gateway.snapshot,
      "sessions.catalog.list",
      "operator.read",
    ) ||
      (status.hasLoaded &&
        !status.awaitingGateway &&
        owner.sessionCatalogLive.requestGeneration === null &&
        catalogs.every(
          (catalog) =>
            !owner.loadingMoreSessionCatalogIds.has(catalog.id) && isSessionCatalogSettled(catalog),
        )))
  );
}

export function visibleSessionCatalogClient(
  owner: SessionCatalogDataOwner,
): GatewayBrowserClient | null {
  if (document.visibilityState === "hidden") {
    return null;
  }
  return owner.sessionCatalogGatewayClient();
}

export function refreshSessionCatalogsInBackground(owner: SessionCatalogDataOwner): Promise<void> {
  const context = owner.context;
  const scope = owner.sessionCatalogLive.refreshScope;
  return context.connectionBootstrap.run(
    scope,
    async () => {
      if (
        owner.context === context &&
        owner.sessionCatalogLive.refreshScope === scope &&
        owner.isSessionDataHostConnected
      ) {
        await owner.refreshSessionCatalogs();
      }
    },
    { background: true },
  );
}

export function resolveSessionCatalogAgentId(owner: SessionCatalogDataOwner): string | null {
  const context = owner.context;
  const gateway = context.gateway.snapshot;
  if (
    gateway.phase === "connected" &&
    !canCallGatewayMethod(gateway, "sessions.catalog.list", "operator.read")
  ) {
    return null;
  }
  const agentsState = context.agents.state;
  const agentsList =
    gateway.phase === "connected" &&
    gateway.client &&
    agentsState.connected &&
    agentsState.client === gateway.client
      ? agentsState.agentsList
      : null;
  const rawSelected = context.agentSelection.state.selectedId;
  const selected = rawSelected?.trim() ? normalizeAgentId(rawSelected) : null;
  if (agentsList) {
    if (selected && agentsList.agents.some((agent) => normalizeAgentId(agent.id) === selected)) {
      return selected;
    }
    const defaultId = normalizeAgentId(agentsList.defaultId);
    return agentsList.agents.some((agent) => normalizeAgentId(agent.id) === defaultId)
      ? defaultId
      : null;
  }
  if (gateway.phase !== "connected" || !gateway.hello || !gateway.assistantAgentId) {
    return null;
  }
  const helloDefault = normalizeAgentId(gateway.assistantAgentId);
  return selected && selected !== helloDefault ? null : helloDefault;
}

export function scheduleSessionCatalogRefresh(owner: SessionCatalogDataOwner): void {
  if (!visibleSessionCatalogClient(owner)) {
    owner.sessionCatalogLive.runtime?.cancelScheduledRefreshes();
    return;
  }
  const live = owner.sessionCatalogLive.runtime;
  if (live) {
    live.scheduleActivation(() => requestSessionCatalogRefresh(owner));
  } else {
    void requestSessionCatalogRefresh(owner);
  }
}

function requestSessionCatalogRefresh(owner: SessionCatalogDataOwner): Promise<void> {
  const live = owner.sessionCatalogLive.runtime;
  if (!live) {
    return refreshSessionCatalogsInBackground(owner);
  }
  return live.requestRefresh({
    visible: document.visibilityState !== "hidden",
    connected:
      owner.isSessionDataHostConnected &&
      owner.sessionCatalogAgentId !== null &&
      Boolean(owner.sessionCatalogGatewayClient()),
    generation: owner.sessionScopeGeneration,
    refresh: () => refreshSessionCatalogsInBackground(owner),
  });
}

export function updateSessionCatalogData(owner: SessionCatalogDataOwner): void {
  owner.synchronizeSessionScope();
  if (
    !visibleSessionCatalogClient(owner) ||
    owner.sessionCatalogLive.importFailed ||
    owner.sessionCatalogLive.runtime?.hasRequested ||
    owner.sessionCatalogLive.requestGeneration === owner.sessionScopeGeneration
  ) {
    return;
  }
  void refreshSessionCatalogsInBackground(owner);
}

export function applySessionCatalogHostEvent(owner: SessionCatalogDataOwner, payload: unknown) {
  const live = owner.sessionCatalogLive.runtime;
  if (live) {
    loadCatalogData.peek()?.applySessionCatalogHostEvent(owner, live, payload);
  }
}

async function withCatalogRuntime(
  owner: SessionCatalogDataOwner,
  run: (runtime: Awaited<ReturnType<typeof loadCatalogData>>) => Promise<void>,
): Promise<void> {
  const connection = owner.sessionCatalogLive;
  let runtime = loadCatalogData.peek();
  if (runtime) {
    connection.importFailed = false;
    return run(runtime);
  }
  const scope = connection.refreshScope;
  const client = owner.sessionCatalogGatewayClient();
  const current = () =>
    scope === connection.refreshScope &&
    owner.isSessionDataHostConnected &&
    client === owner.sessionCatalogGatewayClient();
  try {
    runtime = await loadCatalogData();
  } catch (error) {
    if (current()) {
      connection.importFailed = true;
      withdrawFreshSessionCatalogs(owner, sessionCatalogRequestError(error));
      owner.sessionCatalogRefreshStatus = failPanelRefresh(
        owner.sessionCatalogRefreshStatus,
        error,
        owner.context.gateway.snapshot,
      );
      owner.requestSessionDataUpdate();
    }
    return;
  }
  if (current()) {
    connection.importFailed = false;
    return run(runtime);
  }
}

export async function refreshSessionCatalogs(owner: SessionCatalogDataOwner) {
  owner.synchronizeSessionScope();
  if (!visibleSessionCatalogClient(owner) || !owner.sessionCatalogAgentId) {
    return;
  }
  return withCatalogRuntime(owner, (runtime) => runtime.refreshSessionCatalogs(owner));
}

export function invalidateSessionCatalogs(owner: SessionCatalogDataOwner): void {
  owner.sessionCatalogLive.clear();
  withdrawFreshSessionCatalogs(owner);
  void requestSessionCatalogRefresh(owner);
}

export async function loadMoreSessionCatalog(
  owner: SessionCatalogDataOwner,
  catalogId: string,
  selection: "more" | "retry" | readonly string[] = "more",
  discovering = false,
): Promise<void> {
  if (!owner.sessionCatalogs.some((catalog) => catalog.id === catalogId)) {
    return;
  }
  return withCatalogRuntime(owner, (runtime) =>
    runtime.loadMoreSessionCatalog(owner, catalogId, selection, discovering),
  );
}

export function selectSessionCatalogProfileRelation(
  catalogs: readonly SessionCatalog[],
  { ownerId, involvingMe }: { ownerId: string | null; involvingMe: boolean },
  selfId?: string,
): SessionCatalogProfileRelation | undefined {
  if (
    !catalogs.some((catalog) => catalog.capabilities.profileRelation) ||
    (!involvingMe && !ownerId)
  ) {
    return undefined;
  }
  return {
    relationship: involvingMe ? "involving" : "owned",
    target:
      ownerId && !involvingMe && ownerId !== selfId
        ? { type: "local-profile", id: ownerId }
        : { type: "me" },
  };
}
