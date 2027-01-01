import type {
  SessionCatalog,
  SessionCatalogProfileRelation,
  SessionsCatalogArchiveParams,
  SessionsCatalogImportParams,
  SessionsCatalogImportResult,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { SidebarNavigationView } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { PresencePayload } from "../app/user-profile.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { readSessionMethodScopeAccess } from "../lib/session-method-access.ts";
import {
  buildCatalogSessionKey,
  type CatalogSessionContinuedDetail,
} from "../lib/sessions/catalog-key.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  refreshSessionCatalogsLive,
  SessionCatalogLiveState,
} from "./app-sidebar-session-catalog-live.ts";
import { loadSidebarSessionCatalog } from "./app-sidebar-session-catalog-loader.ts";
import {
  excludeSessionCatalogRows,
  isNodeInventoryFailure,
  preserveExpandedCatalogHost,
  refetchExpandedSessionCatalogPages,
  sessionCatalogFailed,
  sessionCatalogPageFailed,
  sessionCatalogRequestError,
} from "./app-sidebar-session-catalog-state.ts";
import {
  bindAdoptedCatalogSession,
  isSessionCatalogSettled,
} from "./app-sidebar-session-catalogs.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import type {
  SidebarSessionMutationScope,
  SidebarCatalogSessionMutationScope,
  SidebarSessionOwnerFilter,
  SidebarSessionStatusFilter,
  SidebarSavedPinTime,
} from "./app-sidebar-session-types.ts";
import {
  completePanelRefresh,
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

export interface SessionCatalogDataOwner {
  readonly context: ApplicationContext;
  readonly isSessionDataHostConnected: boolean;
  readonly sessionCatalogRowsVisible: boolean;
  readonly sessionCatalogProfileRelation?: SessionCatalogProfileRelation;
  sessionCatalogs: SessionCatalog[];
  sessionCatalogRefreshStatus: PanelRefreshStatus;
  loadingMoreSessionCatalogIds: ReadonlySet<string>;
  readonly sessionCatalogLive: SessionCatalogLiveState;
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

function withdrawFreshSessionCatalogs(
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

function visibleSessionCatalogClient(owner: SessionCatalogDataOwner): GatewayBrowserClient | null {
  if (document.visibilityState === "hidden") {
    return null;
  }
  return owner.sessionCatalogGatewayClient();
}

function refreshSessionCatalogsInBackground(owner: SessionCatalogDataOwner): Promise<void> {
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
    owner.sessionCatalogLive.cancelScheduledRefreshes();
    return;
  }
  owner.sessionCatalogLive.scheduleActivation(() => requestSessionCatalogRefresh(owner));
}

function requestSessionCatalogRefresh(owner: SessionCatalogDataOwner): Promise<void> {
  return owner.sessionCatalogLive.requestRefresh({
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
    owner.sessionCatalogLive.hasRequested ||
    owner.sessionCatalogLive.requestGeneration === owner.sessionScopeGeneration
  ) {
    return;
  }
  void refreshSessionCatalogsInBackground(owner);
}

export function applySessionCatalogHostEvent(
  owner: SessionCatalogDataOwner,
  payload: unknown,
): void {
  const update = owner.sessionCatalogLive.applyHost({
    payload,
    agentId: owner.sessionCatalogAgentId ?? "",
    catalogs: owner.sessionCatalogs,
    pageDepths: owner.sessionCatalogPageDepths,
  });
  if (!update) {
    return;
  }
  owner.sessionCatalogs = update.catalogs;
  if (update.replay) {
    void replayFreshSessionCatalogHost(owner, update.replay);
  }
  if (owner.sessionCatalogRowsVisible) {
    owner.requestSessionDataUpdate();
  }
}

async function replayFreshSessionCatalogHost(
  owner: SessionCatalogDataOwner,
  catalog: SessionCatalog,
): Promise<void> {
  const client = owner.sessionCatalogGatewayClient();
  const agentId = owner.sessionCatalogAgentId;
  if (!client || !agentId) {
    return;
  }
  const generation = owner.sessionScopeGeneration;
  const scope = owner.sessionCatalogLive.refreshScope;
  const host = catalog.hosts[0]!;
  const pending = preserveExpandedCatalogHost({ ...host, pending: true }, undefined, true);
  const replaceHost = (replacement: typeof host) => {
    owner.sessionCatalogs = owner.sessionCatalogs.map((current) =>
      current.id === catalog.id
        ? {
            ...current,
            hosts: current.hosts.map((entry) =>
              entry.hostId === host.hostId ? replacement : entry,
            ),
          }
        : current,
    );
    owner.requestSessionDataUpdate();
  };
  replaceHost(pending);
  const isCurrent = () =>
    isCurrentSessionCatalogRequest(owner, client, generation) &&
    owner.sessionCatalogLive.refreshScope === scope &&
    owner.sessionCatalogs
      .find((current) => current.id === catalog.id)
      ?.hosts.find((entry) => entry.hostId === host.hostId) === pending;
  const [replayed] = await refetchExpandedSessionCatalogPages({
    catalogs: [catalog],
    previousCatalogs: [],
    client,
    agentId,
    profileRelation: owner.sessionCatalogProfileRelation,
    pageDepths: owner.sessionCatalogPageDepths,
    isCurrent,
    canRequestPage: () => isCurrent() && document.visibilityState !== "hidden",
  });
  if (isCurrent() && replayed?.hosts[0]) {
    replaceHost(replayed.hosts[0]);
  }
}

export function applySessionCatalogContinuation(
  owner: SessionCatalogDataOwner,
  detail: CatalogSessionContinuedDetail,
): void {
  const rawAgentId = typeof detail?.agentId === "string" ? detail.agentId.trim() : "";
  const eventAgentId = rawAgentId ? normalizeAgentId(rawAgentId) : null;
  const currentAgentId = owner.sessionCatalogAgentId
    ? normalizeAgentId(owner.sessionCatalogAgentId)
    : null;
  if (!detail?.sessionKey || !eventAgentId || eventAgentId !== currentAgentId) {
    return;
  }
  owner.sessionCatalogLive.discoveryPages.clear();
  owner.sessionCatalogs = bindAdoptedCatalogSession(owner.sessionCatalogs, detail);
  owner.requestSessionDataUpdate();
}

export async function refreshSessionCatalogs(owner: SessionCatalogDataOwner): Promise<void> {
  owner.synchronizeSessionScope();
  const agentId = owner.sessionCatalogAgentId;
  const client = visibleSessionCatalogClient(owner);
  if (!client || !agentId) {
    return;
  }
  const generation = owner.sessionScopeGeneration;
  owner.requestSessionDataUpdate();
  await refreshSessionCatalogsLive({
    live: owner.sessionCatalogLive,
    client,
    agentId,
    profileRelation: owner.sessionCatalogProfileRelation,
    generation,
    currentGeneration: () => owner.sessionScopeGeneration,
    currentClient: () => owner.sessionCatalogGatewayClient(),
    catalogs: () => owner.sessionCatalogs,
    pageDepths: owner.sessionCatalogPageDepths,
    connected: () => owner.isSessionDataHostConnected,
    withdrawPrevious: () => {
      owner.loadingMoreSessionCatalogIds = new Set();
      withdrawFreshSessionCatalogs(owner);
    },
    applyFinal: (catalogs) => {
      owner.sessionCatalogs = owner.sessionCatalogLive.resumeDiscovery(catalogs);
      owner.sessionCatalogRefreshStatus = completePanelRefresh();
      owner.requestSessionDataUpdate();
    },
    continueRefresh: async () => {
      const discoveryGeneration = owner.sessionScopeGeneration;
      const scope = owner.sessionCatalogLive.refreshScope;
      const discoveryClient = visibleSessionCatalogClient(owner);
      if (!discoveryClient || !owner.isSessionDataHostConnected) {
        return;
      }
      while (
        discoveryGeneration === owner.sessionScopeGeneration &&
        scope === owner.sessionCatalogLive.refreshScope &&
        discoveryClient === visibleSessionCatalogClient(owner) &&
        owner.isSessionDataHostConnected
      ) {
        const hiddenIds = new Set(owner.sessionCatalogIdsWithoutVisibleRows());
        const pages = owner.sessionCatalogs.flatMap((catalog) => {
          if (!hiddenIds.has(catalog.id) || catalog.pending || catalog.error) {
            return [];
          }
          const hostIds = catalog.hosts
            .filter((host) => host.nextCursor && !host.pending && !host.error)
            .map((host) => host.hostId);
          return hostIds.length > 0 ? [{ catalogId: catalog.id, hostIds }] : [];
        });
        if (pages.length === 0) {
          return;
        }
        const revision = owner.sessionCatalogRevision;
        await Promise.all(
          pages.map(({ catalogId, hostIds }) =>
            loadMoreSessionCatalog(owner, catalogId, hostIds, true),
          ),
        );
        if (revision === owner.sessionCatalogRevision) {
          return;
        }
      }
    },
    applyError: (error) => {
      withdrawFreshSessionCatalogs(owner, sessionCatalogRequestError(error));
      owner.sessionCatalogRefreshStatus = failPanelRefresh(
        owner.sessionCatalogRefreshStatus,
        error,
        owner.context.gateway.snapshot,
      );
      owner.requestSessionDataUpdate();
    },
    refresh: () => refreshSessionCatalogsInBackground(owner),
  });
  owner.requestSessionDataUpdate();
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
  owner.synchronizeSessionScope();
  if (owner.loadingMoreSessionCatalogIds.has(catalogId)) {
    return;
  }
  const catalog = owner.sessionCatalogs.find((candidate) => candidate.id === catalogId);
  if (!catalog) {
    return;
  }
  const retry = selection === "retry";
  const failed = retry ? catalog.hosts.filter(sessionCatalogPageFailed) : [];
  if (failed.some(isNodeInventoryFailure)) {
    return owner.refreshSessionCatalogs();
  }
  const { lastPageCursors } = owner.sessionCatalogLive;
  const initial = new Map(
    failed
      .filter(
        (host) =>
          !host.nextCursor ||
          lastPageCursors.get(sessionCatalogHostKey(catalogId, host.hostId)) !== host.nextCursor,
      )
      .map((host) => [host.hostId, host]),
  );
  const selectedHostIds = typeof selection === "string" ? undefined : new Set(selection);
  const cursors = Object.fromEntries(
    catalog.hosts.flatMap((host) =>
      host.nextCursor &&
      (!retry ||
        ((sessionCatalogPageFailed(catalog) || sessionCatalogPageFailed(host)) &&
          lastPageCursors.get(sessionCatalogHostKey(catalogId, host.hostId)) ===
            host.nextCursor)) &&
      (!selectedHostIds || selectedHostIds.has(host.hostId))
        ? [[host.hostId, host.nextCursor] as const]
        : [],
    ),
  );
  const retryFresh = catalog.requiresFreshList && (retry || sessionCatalogFailed(catalog));
  const hostIds = [...initial.keys(), ...Object.keys(cursors)];
  if (hostIds.length === 0 && !retryFresh) {
    if (retry && sessionCatalogPageFailed(catalog)) {
      await owner.refreshSessionCatalogs();
    }
    return;
  }
  const client = owner.sessionCatalogGatewayClient();
  const agentId = resolveSessionCatalogAgentId(owner);
  if (!client || !agentId || agentId !== owner.sessionCatalogAgentId) {
    return;
  }
  if (catalog.requiresFreshList) {
    if (!retryFresh) {
      for (const hostId of Object.keys(cursors)) {
        const key = sessionCatalogHostKey(catalogId, hostId);
        owner.sessionCatalogPageDepths.set(key, (owner.sessionCatalogPageDepths.get(key) ?? 0) + 1);
      }
    }
    if (owner.sessionCatalogLive.requestGeneration === owner.sessionScopeGeneration) {
      owner.sessionCatalogLive.refreshPending = true;
    } else {
      await owner.refreshSessionCatalogs();
    }
    return;
  }
  const generation = owner.sessionScopeGeneration;
  const scope = owner.sessionCatalogLive.refreshScope;
  const isCurrent = () =>
    isCurrentSessionCatalogRequest(owner, client, generation) &&
    owner.sessionCatalogLive.refreshScope === scope;
  owner.loadingMoreSessionCatalogIds = new Set([...owner.loadingMoreSessionCatalogIds, catalogId]);
  for (const [hostId, cursor] of Object.entries(cursors)) {
    lastPageCursors.set(sessionCatalogHostKey(catalogId, hostId), cursor);
  }
  for (const hostId of initial.keys()) {
    lastPageCursors.delete(sessionCatalogHostKey(catalogId, hostId));
  }
  owner.requestSessionDataUpdate();
  try {
    let { catalogs } = await client.request<SessionsCatalogListResult>("sessions.catalog.list", {
      agentId,
      catalogId,
      ...(owner.sessionCatalogProfileRelation && catalog.capabilities.profileRelation
        ? { profileRelation: owner.sessionCatalogProfileRelation }
        : {}),
      hostIds,
      ...(Object.keys(cursors).length ? { cursors } : {}),
    });
    if (retry && isCurrent()) {
      const page = catalogs.find((candidate) => candidate.id === catalogId);
      if (
        !page ||
        (!page.pending &&
          !sessionCatalogPageFailed(page) &&
          hostIds.some((id) => !page.hosts.some((host) => host.hostId === id)))
      ) {
        await owner.refreshSessionCatalogs();
        return;
      }
    }
    const { applySessionCatalogPage } = await loadSidebarSessionCatalog();
    if (initial.size && isCurrent()) {
      const pageDepths = new Map<string, number>();
      for (const hostId of initial.keys()) {
        const key = sessionCatalogHostKey(catalogId, hostId);
        const depth = owner.sessionCatalogPageDepths.get(key);
        if (depth) {
          pageDepths.set(key, depth);
        }
      }
      if (pageDepths.size) {
        catalogs = await refetchExpandedSessionCatalogPages({
          catalogs,
          previousCatalogs: [catalog],
          client,
          agentId,
          profileRelation: owner.sessionCatalogProfileRelation,
          pageDepths,
          isCurrent,
          canRequestPage: () => isCurrent() && document.visibilityState !== "hidden",
        });
      }
    }
    if (!isCurrent()) {
      return;
    }
    applySessionCatalogPage(owner, catalogId, cursors, { catalogs }, discovering, initial);
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    owner.sessionCatalogs = owner.sessionCatalogs.map((candidate) =>
      candidate.id === catalogId
        ? { ...candidate, error: sessionCatalogRequestError(error) }
        : candidate,
    );
    owner.requestSessionDataUpdate();
    owner.sessionCatalogRevision += 1;
  } finally {
    if (isCurrent()) {
      const loading = new Set(owner.loadingMoreSessionCatalogIds);
      loading.delete(catalogId);
      owner.loadingMoreSessionCatalogIds = loading;
      owner.requestSessionDataUpdate();
    }
  }
}

function isCurrentSessionCatalogRequest(
  owner: SessionCatalogDataOwner,
  client: GatewayBrowserClient,
  generation: number,
): boolean {
  return (
    generation === owner.sessionScopeGeneration && client === owner.sessionCatalogGatewayClient()
  );
}

export async function archiveSessionCatalog(
  owner: SessionCatalogDataOwner & {
    pendingCatalogArchives: ReadonlySet<string>;
    isSessionMutationScopeCurrent(scope: SidebarSessionMutationScope): boolean;
    invalidateSessionCatalogs(): void;
  },
  scope: SidebarCatalogSessionMutationScope,
  params: SessionsCatalogArchiveParams,
): Promise<void> {
  const generation = scope.catalogGeneration;
  const key = buildCatalogSessionKey(params);
  owner.pendingCatalogArchives = new Set([...owner.pendingCatalogArchives, key]);
  owner.requestSessionDataUpdate();
  try {
    await scope.client.request("sessions.catalog.archive", params);
    if (generation === owner.sessionScopeGeneration && owner.isSessionMutationScopeCurrent(scope)) {
      owner.sessionCatalogs = excludeSessionCatalogRows(owner.sessionCatalogs, new Set([key]));
      owner.invalidateSessionCatalogs();
    }
  } finally {
    if (generation === owner.sessionScopeGeneration) {
      owner.pendingCatalogArchives = new Set(
        [...owner.pendingCatalogArchives].filter((entry) => entry !== key),
      );
      owner.requestSessionDataUpdate();
    }
  }
}

export async function importSessionCatalog(
  owner: SessionCatalogDataOwner & {
    isSessionMutationScopeCurrent(scope: SidebarSessionMutationScope): boolean;
    refreshSidebarSessions(agentId?: string): Promise<void>;
  },
  scope: SidebarCatalogSessionMutationScope,
  params: SessionsCatalogImportParams,
): Promise<SessionsCatalogImportResult | null> {
  const isCurrent = () =>
    scope.catalogGeneration === owner.sessionScopeGeneration &&
    owner.isSessionMutationScopeCurrent(scope);
  if (!isCurrent()) {
    return null;
  }
  const access = readSessionMethodScopeAccess(scope.gateway.snapshot.hello?.auth, {
    method: "sessions.catalog.import",
    requiredScope: "operator.write",
  });
  if (!access.allowed) {
    throw new Error(access.reason);
  }
  const result = await scope.client.request<SessionsCatalogImportResult>(
    "sessions.catalog.import",
    params,
  );
  if (!isCurrent()) {
    return null;
  }
  void owner.refreshSidebarSessions(params.agentId);
  return result;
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
