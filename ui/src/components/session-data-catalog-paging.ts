import type {
  SessionCatalog,
  SessionsCatalogListResult,
  SessionsCatalogArchiveParams,
  SessionsCatalogImportParams,
  SessionsCatalogImportResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { readSessionMethodScopeAccess } from "../lib/session-method-access.ts";
import {
  buildCatalogSessionKey,
  type CatalogSessionContinuedDetail,
} from "../lib/sessions/catalog-key.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  refreshSessionCatalogsLive,
  SessionCatalogLiveState,
} from "./app-sidebar-session-catalog-live.ts";
import { applySessionCatalogPage } from "./app-sidebar-session-catalog-pages.ts";
import {
  isNodeInventoryFailure,
  refetchExpandedSessionCatalogPages,
  sessionCatalogFailed,
  sessionCatalogPageFailed,
} from "./app-sidebar-session-catalog-state.ts";
import {
  excludeSessionCatalogRows,
  preserveExpandedCatalogHost,
  sessionCatalogRequestError,
} from "./app-sidebar-session-catalogs.ts";
import {
  sessionCatalogHostKey,
  type SidebarSessionMutationScope,
  type SidebarCatalogSessionMutationScope,
} from "./app-sidebar-session-types.ts";
import { completePanelRefresh, failPanelRefresh } from "./panel-refresh-status-state.ts";
import {
  type SessionCatalogDataOwner,
  resolveSessionCatalogAgentId,
  visibleSessionCatalogClient,
  refreshSessionCatalogsInBackground,
  withdrawFreshSessionCatalogs,
} from "./session-data-catalog.ts";

function liveState(owner: SessionCatalogDataOwner) {
  const connection = owner.sessionCatalogLive;
  return (connection.runtime ??= new SessionCatalogLiveState(connection.discoveryPages));
}

export function applySessionCatalogHostEvent(
  owner: SessionCatalogDataOwner,
  live: SessionCatalogLiveState,
  payload: unknown,
): void {
  const update = live.applyHost({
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
    void replayFreshSessionCatalogHost(owner, live, update.replay);
  }
  if (owner.sessionCatalogRowsVisible) {
    owner.requestSessionDataUpdate();
  }
}

async function replayFreshSessionCatalogHost(
  owner: SessionCatalogDataOwner,
  live: SessionCatalogLiveState,
  catalog: SessionCatalog,
): Promise<void> {
  const client = owner.sessionCatalogGatewayClient();
  const agentId = owner.sessionCatalogAgentId;
  if (!client || !agentId) {
    return;
  }
  const generation = owner.sessionScopeGeneration;
  const scope = live.refreshScope;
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
    live.refreshScope === scope &&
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

export async function refreshSessionCatalogs(owner: SessionCatalogDataOwner): Promise<void> {
  const live = liveState(owner);
  const agentId = owner.sessionCatalogAgentId;
  const client = visibleSessionCatalogClient(owner);
  if (!client || !agentId) {
    return;
  }
  const generation = owner.sessionScopeGeneration;
  owner.requestSessionDataUpdate();
  await refreshSessionCatalogsLive({
    live,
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
      owner.sessionCatalogs = live.resumeDiscovery(catalogs);
      owner.sessionCatalogRefreshStatus = completePanelRefresh();
      owner.requestSessionDataUpdate();
    },
    continueRefresh: async () => {
      const discoveryGeneration = owner.sessionScopeGeneration;
      const scope = live.refreshScope;
      const discoveryClient = visibleSessionCatalogClient(owner);
      if (!discoveryClient || !owner.isSessionDataHostConnected) {
        return;
      }
      while (
        discoveryGeneration === owner.sessionScopeGeneration &&
        scope === live.refreshScope &&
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

export async function loadMoreSessionCatalog(
  owner: SessionCatalogDataOwner,
  catalogId: string,
  selection: "more" | "retry" | readonly string[] = "more",
  discovering = false,
): Promise<void> {
  owner.synchronizeSessionScope();
  const live = liveState(owner);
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
  const { lastPageCursors } = live;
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
    if (live.requestGeneration === owner.sessionScopeGeneration) {
      live.refreshPending = true;
    } else {
      await owner.refreshSessionCatalogs();
    }
    return;
  }
  const generation = owner.sessionScopeGeneration;
  const scope = live.refreshScope;
  const isCurrent = () =>
    isCurrentSessionCatalogRequest(owner, client, generation) && live.refreshScope === scope;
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

function bindAdoptedCatalogSession(
  catalogs: readonly SessionCatalog[],
  detail: CatalogSessionContinuedDetail,
): SessionCatalog[] {
  return catalogs.map((catalog) =>
    catalog.id === detail.catalogId
      ? {
          ...catalog,
          hosts: catalog.hosts.map((host) =>
            host.hostId === detail.hostId
              ? {
                  ...host,
                  sessions: host.sessions.map((session) =>
                    session.threadId === detail.threadId
                      ? { ...session, sessionKey: detail.sessionKey }
                      : session,
                  ),
                }
              : host,
          ),
        }
      : catalog,
  );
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
