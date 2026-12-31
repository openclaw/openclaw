import type { SessionCatalog } from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { loadCatalogPage } from "./app-sidebar-session-catalog-apply.ts";
import {
  preserveExpandedCatalogHost,
  refetchExpandedSessionCatalogPages,
  sessionCatalogRequestError,
} from "./app-sidebar-session-catalog-state.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import {
  refreshSessionCatalogs,
  resolveSessionCatalogAgentId,
  type SessionCatalogDataOwner,
} from "./session-data-catalog.ts";
export { readSessionCatalogWindow as replaySessionCatalogHost } from "./app-sidebar-session-catalog-apply.ts";
export {
  memoizedSidebarCatalogRows,
  renderSessionCatalogGroups,
  revealSidebarCatalogSelection,
} from "./app-sidebar-session-catalog-render.tsx";

export async function loadMoreSessionCatalog(
  owner: SessionCatalogDataOwner,
  catalogId: string,
  hostIds?: readonly string[],
  discovering = false,
): Promise<void> {
  if (owner.loadingMoreSessionCatalogIds.has(catalogId)) {
    return;
  }
  const catalog = owner.sessionCatalogs.find((candidate) => candidate.id === catalogId);
  const selectedHostIds = hostIds ? new Set(hostIds) : undefined;
  const cursors = Object.fromEntries(
    (catalog?.hosts ?? []).flatMap((host) =>
      host.nextCursor && (!selectedHostIds || selectedHostIds.has(host.hostId))
        ? [[host.hostId, host.nextCursor] as const]
        : [],
    ),
  );
  const retryFresh =
    catalog?.requiresFreshList && (catalog.error || catalog.hosts.some((host) => host.error));
  if (!catalog || (Object.keys(cursors).length === 0 && !retryFresh)) {
    return;
  }
  const client = owner.sessionCatalogGatewayClient();
  const agentId = resolveSessionCatalogAgentId(owner);
  if (!client || !agentId || agentId !== owner.sessionCatalogAgentId) {
    return;
  }
  const live = owner.sessionCatalogLive;
  live.paging ??= new SessionCatalogPaging(live.queuedPages);
  let keys: Set<string> | undefined;
  if (!discovering) {
    keys = new Set(
      retryFresh ? [] : Object.keys(cursors).map((id) => sessionCatalogHostKey(catalogId, id)),
    );
    live.queuedPages.set(catalogId, keys);
    if (!catalog.requiresFreshList && live.requestGeneration !== null) {
      for (const key of keys) {
        live.claimed.add(key);
      }
    }
  }
  if (catalog.requiresFreshList) {
    if (discovering) {
      for (const hostId of Object.keys(cursors)) {
        const key = sessionCatalogHostKey(catalogId, hostId);
        owner.sessionCatalogPageDepths.set(key, (owner.sessionCatalogPageDepths.get(key) ?? 0) + 1);
      }
    }
    if (live.requestGeneration === owner.sessionScopeGeneration) {
      live.refreshPending = true;
    } else {
      await refreshSessionCatalogs(owner);
    }
    return;
  }
  const generation = owner.sessionScopeGeneration;
  const scope = owner.sessionCatalogLive.refreshScope;
  const isCurrent = () =>
    owner.sessionScopeGeneration === generation &&
    client === owner.sessionCatalogGatewayClient() &&
    owner.sessionCatalogLive.refreshScope === scope;
  owner.loadingMoreSessionCatalogIds = new Set([...owner.loadingMoreSessionCatalogIds, catalogId]);
  owner.requestSessionDataUpdate();
  try {
    await loadCatalogPage(owner, catalog, cursors, client, agentId, keys, isCurrent);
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
      if (keys && live.queuedPages.get(catalogId) === keys) {
        live.queuedPages.delete(catalogId);
      }
      const loading = new Set(owner.loadingMoreSessionCatalogIds);
      loading.delete(catalogId);
      owner.loadingMoreSessionCatalogIds = loading;
      owner.requestSessionDataUpdate();
    }
  }
}

export class SessionCatalogPaging {
  foreground = new Set<string>();

  constructor(private readonly queued: Map<string, Set<string>>) {}

  async replayFreshHost(
    owner: SessionCatalogDataOwner,
    catalog: SessionCatalog,
    isCurrentSessionCatalogRequest: (
      owner: SessionCatalogDataOwner,
      client: GatewayBrowserClient,
      generation: number,
    ) => boolean,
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
      foreground: this.foreground,
      waitForPages: () => owner.sessionCatalogLive.pendingReplays.wait(pending),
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

  beginRefresh(depths: Map<string, number>) {
    this.foreground = new Set(this.queued.keys());
    for (const keys of this.queued.values()) {
      for (const key of keys) {
        depths.set(key, (depths.get(key) ?? 0) + 1);
      }
    }
    this.queued.clear();
  }

  retry() {
    for (const id of this.foreground) {
      if (!this.queued.has(id)) {
        this.queued.set(id, new Set());
      }
    }
  }

  resumeDiscovery(
    catalogs: SessionCatalog[],
    discoveryPages: SessionCatalogDataOwner["sessionCatalogLive"]["discoveryPages"],
  ): SessionCatalog[] {
    if (!discoveryPages.size) {
      return catalogs;
    }
    const currentKeys = new Set<string>();
    const result = catalogs.map((catalog) => ({
      ...catalog,
      hosts: catalog.hosts.map((host) => {
        const key = sessionCatalogHostKey(catalog.id, host.hostId);
        currentKeys.add(key);
        if (catalog.requiresFreshList) {
          discoveryPages.delete(key);
          return host;
        }
        const discovery = discoveryPages.get(key);
        if (!discovery || host.pending || host.error || catalog.error) {
          return host;
        }
        if (host.sessions.length > 0 || host.nextCursor !== discovery.headCursor) {
          discoveryPages.delete(key);
          return host;
        }
        return { ...host, nextCursor: discovery.nextCursor };
      }),
    }));
    for (const key of discoveryPages.keys()) {
      if (!currentKeys.has(key)) {
        discoveryPages.delete(key);
      }
    }
    return result;
  }
}

export async function discoverCatalogPages(owner: SessionCatalogDataOwner, current: () => boolean) {
  while (current()) {
    const hiddenIds = new Set(owner.sessionCatalogIdsWithoutVisibleRows());
    const pages = owner.sessionCatalogs.flatMap((catalog) => {
      if (
        !hiddenIds.has(catalog.id) ||
        catalog.pending ||
        catalog.error ||
        owner.loadingMoreSessionCatalogIds.has(catalog.id)
      ) {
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
}
