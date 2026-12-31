import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogSession,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import {
  CatalogReplayWaiters,
  type refetchExpandedSessionCatalogPages,
  sessionCatalogRequestError,
  preserveExpandedCatalogHost,
  sessionCatalogPageFailed,
} from "./app-sidebar-session-catalog-state.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import type { SessionCatalogDataOwner } from "./session-data-catalog.ts";

function repeatedCatalogCursorError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPaginationFailed") };
}

function missingCatalogPageError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPageMissingHost") };
}

function createCatalogPageAppender(first: readonly SessionCatalogSession[]) {
  const sessions = first.slice();
  const earlierIds = new Set<string>();
  let indexedRows = 0;
  return (page: readonly SessionCatalogSession[]) => {
    for (; indexedRows < sessions.length; indexedRows += 1) {
      earlierIds.add(sessions[indexedRows]!.threadId);
    }
    for (const session of page) {
      if (!earlierIds.has(session.threadId)) {
        sessions.push(session);
      }
    }
    return sessions;
  };
}

function mergeSessionCatalogPage(params: {
  current: SessionCatalog;
  page: SessionCatalog | undefined;
  cursors: Readonly<Record<string, string>>;
  previousCursors?: ReadonlyMap<string, ReadonlySet<string>>;
}): { catalog: SessionCatalog; advancedHostIds: Set<string>; repeatedHostIds: string[] } {
  const page = params.page ?? {
    ...params.current,
    pending: undefined,
    hosts: [],
    error: missingCatalogPageError(),
  };
  const pageHosts = new Map(page.hosts.map((host) => [host.hostId, host]));
  const advancedHostIds = new Set<string>();
  const repeatedHostIds: string[] = [];
  const hosts = params.current.hosts.map((host) => {
    const { hostId } = host;
    const requestedCursor = params.cursors[hostId];
    const pageHost = pageHosts.get(hostId);
    if (requestedCursor === undefined || host.nextCursor !== requestedCursor) {
      return host;
    }
    if (sessionCatalogPageFailed(page)) {
      if (page.pending) {
        return { ...host, pending: true };
      }
      const { pending: _pending, ...settledHost } = host;
      return settledHost;
    }
    if (!pageHost) {
      if (page.pending) {
        return { ...host, pending: true };
      }
      const { pending: _pending, ...settledHost } = host;
      return { ...settledHost, error: missingCatalogPageError() };
    }
    if (pageHost.pending || sessionCatalogPageFailed(pageHost)) {
      return preserveExpandedCatalogHost(pageHost, host);
    }
    const { nextCursor, sessions, ...pageHostDetails } = pageHost;
    const replayed = CatalogReplayWaiters.cursors.get(host);
    const repeatedCursor =
      nextCursor === requestedCursor ||
      (nextCursor !== undefined &&
        (replayed?.has(nextCursor) || params.previousCursors?.get(hostId)?.has(nextCursor)));
    if (repeatedCursor) {
      repeatedHostIds.push(hostId);
    } else {
      advancedHostIds.add(hostId);
    }
    const {
      nextCursor: _currentCursor,
      error: _currentError,
      pending: _pending,
      ...currentHost
    } = host;
    const updated = {
      ...currentHost,
      ...pageHostDetails,
      sessions: createCatalogPageAppender(host.sessions)(sessions),
      ...(nextCursor && !repeatedCursor ? { nextCursor } : {}),
      ...(repeatedCursor ? { error: repeatedCatalogCursorError() } : {}),
    };
    if (replayed && nextCursor && !repeatedCursor) {
      replayed.add(requestedCursor);
      CatalogReplayWaiters.cursors.set(updated, replayed);
    }
    return updated;
  });
  const {
    hosts: _currentHosts,
    error: currentError,
    pending: _currentPending,
    ...currentDetails
  } = params.current;
  const { hosts: _pageHosts, error: pageError, ...pageDetails } = page;
  return {
    catalog: {
      ...currentDetails,
      ...pageDetails,
      hosts,
      ...(pageError || (page.pending && currentError) ? { error: pageError ?? currentError } : {}),
    },
    advancedHostIds,
    repeatedHostIds,
  };
}

export function applySessionCatalogPage(
  owner: SessionCatalogDataOwner,
  catalogId: string,
  cursors: Record<string, string>,
  result: SessionsCatalogListResult,
  discovering: boolean,
  intent?: Set<string>,
) {
  const page = result.catalogs.find((candidate) => candidate.id === catalogId);
  const current = owner.sessionCatalogs.find((candidate) => candidate.id === catalogId);
  if (!current) {
    return;
  }
  const discoveryPages = owner.sessionCatalogLive.discoveryPages;
  const firstHostIndex = discovering ? new Map<string, number>() : undefined;
  const previousCursors = new Map<string, ReadonlySet<string>>();
  current.hosts.forEach(({ hostId }, index) => {
    if (firstHostIndex && !firstHostIndex.has(hostId)) {
      firstHostIndex.set(hostId, index);
    }
    const discovery = discoveryPages.get(sessionCatalogHostKey(catalogId, hostId));
    if (discovery) {
      previousCursors.set(hostId, discovery.cursors);
    }
  });
  const merged = mergeSessionCatalogPage({
    current,
    page,
    cursors,
    previousCursors,
  });
  for (const hostId of merged.repeatedHostIds) {
    discoveryPages.delete(sessionCatalogHostKey(catalogId, hostId));
  }
  for (const [hostId, cursor] of Object.entries(cursors)) {
    if (!merged.advancedHostIds.has(hostId)) {
      continue;
    }
    const key = sessionCatalogHostKey(catalogId, hostId);
    const discovery = discoveryPages.get(key);
    const index = firstHostIndex?.get(hostId);
    const nextHost = index === undefined ? undefined : merged.catalog.hosts[index];
    const depth = (discovery?.depth ?? owner.sessionCatalogPageDepths.get(key) ?? 0) + 1;
    if (
      index !== undefined &&
      current.hosts[index]?.sessions.length === 0 &&
      nextHost?.sessions.length === 0 &&
      !owner.sessionCatalogPageDepths.has(key)
    ) {
      if (nextHost.nextCursor) {
        const seenCursors = discovery?.cursors ?? new Set<string>();
        seenCursors.add(cursor);
        discoveryPages.set(key, {
          headCursor: discovery?.headCursor ?? cursor,
          nextCursor: nextHost.nextCursor,
          depth,
          cursors: seenCursors,
        });
      } else {
        discoveryPages.delete(key);
      }
    } else {
      discoveryPages.delete(key);
      owner.sessionCatalogPageDepths.set(key, depth);
      if (
        intent?.delete(key) &&
        !intent.size &&
        owner.sessionCatalogLive.queuedPages.get(catalogId) === intent
      ) {
        owner.sessionCatalogLive.queuedPages.delete(catalogId);
      }
    }
  }
  owner.sessionCatalogs = owner.sessionCatalogs.map((candidate) =>
    candidate.id === catalogId ? merged.catalog : candidate,
  );
  owner.requestSessionDataUpdate();
  owner.sessionCatalogRevision += 1;
  if (
    !discovering &&
    merged.catalog.hosts.some((host) => host.nextCursor && merged.advancedHostIds.has(host.hostId))
  ) {
    CatalogReplayWaiters.prepare();
  }
}

export async function readSessionCatalogWindow(
  params: Parameters<typeof refetchExpandedSessionCatalogPages>[0],
  catalog: SessionCatalog,
  host: SessionCatalogHost,
  previous: SessionCatalogHost | undefined,
  pageDepth: number,
): Promise<SessionCatalogHost> {
  const requestedCursors = new Set<string>();
  let sessions = host.sessions;
  let appendPage: ReturnType<typeof createCatalogPageAppender> | undefined;
  let nextCursor = host.nextCursor;
  let pageError = host.error;
  const preserveOnError = (error: NonNullable<SessionCatalog["error"]>) =>
    preserveExpandedCatalogHost(
      { ...host, error },
      previous ?? { ...host, sessions, nextCursor },
      catalog.requiresFreshList,
    );
  for (let loadedPages = 0; loadedPages < pageDepth && nextCursor; loadedPages += 1) {
    if (!params.canRequestPage()) {
      return preserveExpandedCatalogHost(
        catalog.requiresFreshList ? { ...host, pending: true } : host,
        previous,
        catalog.requiresFreshList,
      );
    }
    requestedCursors.add(nextCursor);
    let result: SessionsCatalogListResult;
    try {
      result = await params.client.request<SessionsCatalogListResult>("sessions.catalog.list", {
        agentId: params.agentId,
        ...(params.profileRelation && catalog.capabilities.profileRelation
          ? { profileRelation: params.profileRelation }
          : {}),
        catalogId: catalog.id,
        hostIds: [host.hostId],
        cursors: { [host.hostId]: nextCursor },
      });
    } catch (error) {
      return preserveOnError(sessionCatalogRequestError(error));
    }
    if (!params.isCurrent()) {
      return previous ?? host;
    }
    const page = result.catalogs.find((candidate) => candidate.id === catalog.id);
    const pageHost = page?.hosts.find((candidate) => candidate.hostId === host.hostId);
    if (page && sessionCatalogPageFailed(page)) {
      return preserveOnError(page.error!);
    }
    if (pageHost?.pending || (page?.pending && !pageHost)) {
      return preserveExpandedCatalogHost(
        pageHost ?? { ...host, pending: true },
        previous ?? { ...host, sessions, nextCursor },
        catalog.requiresFreshList,
      );
    }
    if (!pageHost) {
      return preserveOnError(missingCatalogPageError());
    }
    if (sessionCatalogPageFailed(pageHost)) {
      return preserveExpandedCatalogHost(
        { ...host, ...pageHost },
        previous ?? host,
        catalog.requiresFreshList,
      );
    }
    appendPage ??= createCatalogPageAppender(host.sessions);
    sessions = appendPage(pageHost.sessions);
    nextCursor = pageHost.nextCursor;
    pageError = pageHost.error ?? page?.error;
    if (nextCursor && requestedCursors.has(nextCursor)) {
      return preserveOnError(repeatedCatalogCursorError());
    }
  }
  const { nextCursor: _cursor, sessions: _sessions, error: _error, ...freshHost } = host;
  const replayed = Object.assign(
    freshHost,
    { sessions },
    nextCursor ? { nextCursor } : {},
    pageError ? { error: pageError } : {},
  );
  if (replayed.nextCursor && !replayed.pending && !replayed.error) {
    CatalogReplayWaiters.cursors.set(replayed, requestedCursors);
  }
  return replayed;
}

export async function loadCatalogPage(
  owner: SessionCatalogDataOwner,
  catalog: SessionCatalog,
  cursors: Record<string, string>,
  client: GatewayBrowserClient,
  agentId: string,
  intent: Set<string> | undefined,
  isCurrent: () => boolean,
) {
  const catalogId = catalog.id;
  const current = () => owner.sessionCatalogs.find((entry) => entry.id === catalogId);
  const displayed = current();
  if (!displayed || displayed.requiresFreshList) {
    return;
  }
  const requested = new Set(catalog.hosts.filter((host) => Object.hasOwn(cursors, host.hostId)));
  const claimed = new Set<SessionCatalogHost>();
  const hosts = displayed.hosts.map((host) => {
    if (!requested.has(host)) {
      return host;
    }
    if (!host.pending) {
      claimed.add(host);
      return host;
    }
    const { pending: _pending, ...foreground } = host;
    const history = CatalogReplayWaiters.cursors.get(host);
    if (history) {
      CatalogReplayWaiters.cursors.set(foreground, history);
    }
    claimed.add(foreground);
    return foreground;
  });
  if (claimed.size !== requested.size) {
    return;
  }
  if (hosts.some((host, i) => host !== displayed.hosts[i])) {
    owner.sessionCatalogs = owner.sessionCatalogs.map((entry) =>
      entry === displayed ? { ...entry, hosts } : entry,
    );
  }
  let result: SessionsCatalogListResult;
  try {
    result = await client.request<SessionsCatalogListResult>("sessions.catalog.list", {
      agentId,
      catalogId,
      ...(owner.sessionCatalogProfileRelation && catalog.capabilities.profileRelation
        ? { profileRelation: owner.sessionCatalogProfileRelation }
        : {}),
      hostIds: Object.keys(cursors),
      cursors,
    });
  } catch (error) {
    const latest = current();
    if (latest && !latest.requiresFreshList && latest.hosts.some((host) => claimed.has(host))) {
      throw error;
    }
    return;
  }
  if (!isCurrent()) {
    return;
  }
  const latest = current();
  if (!latest || latest.requiresFreshList) {
    return;
  }
  const active = Object.fromEntries(
    latest.hosts
      .filter((host) => claimed.has(host))
      .map((host) => [host.hostId, cursors[host.hostId]!]),
  );
  if (Object.keys(active).length) {
    applySessionCatalogPage(owner, catalogId, active, result, intent === undefined, intent);
  }
}
