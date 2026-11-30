import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionCatalogSession,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import {
  reconcileCatalogFirstPage,
  preserveExpandedCatalogHost,
  sessionCatalogPageFailed,
  sessionCatalogRequestError,
} from "./app-sidebar-session-catalog-state.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import type { SessionCatalogDataOwner } from "./session-data-catalog.ts";

function repeatedCatalogCursorError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPaginationFailed") };
}

function missingCatalogPageError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPageMissingHost") };
}

function mergeCatalogSessionRows(
  first: readonly SessionCatalogSession[],
  second: readonly SessionCatalogSession[],
): SessionCatalogSession[] {
  const seen = new Set(first.map((session) => session.threadId));
  return [...first, ...second.filter((session) => !seen.has(session.threadId))];
}

export function mergeSessionCatalogPage(params: {
  current: SessionCatalog;
  page: SessionCatalog | undefined;
  cursors: Readonly<Record<string, string>>;
  previousCursors?: ReadonlyMap<string, ReadonlySet<string>>;
}): { catalog: SessionCatalog; advancedHostIds: string[]; repeatedHostIds: string[] } {
  const page = params.page ?? {
    ...params.current,
    pending: undefined,
    hosts: [],
    error: missingCatalogPageError(),
  };
  const pageHosts = new Map(page.hosts.map((host) => [host.hostId, host]));
  const advancedHostIds: string[] = [];
  const repeatedHostIds: string[] = [];
  const hosts = params.current.hosts.map((host) => {
    const requestedCursor = params.cursors[host.hostId];
    const pageHost = pageHosts.get(host.hostId);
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
    const repeatedCursor =
      nextCursor === requestedCursor ||
      (nextCursor !== undefined && params.previousCursors?.get(host.hostId)?.has(nextCursor));
    if (repeatedCursor) {
      repeatedHostIds.push(host.hostId);
    } else {
      advancedHostIds.push(host.hostId);
    }
    const {
      nextCursor: _currentCursor,
      error: _currentError,
      pending: _pending,
      ...currentHost
    } = host;
    return {
      ...currentHost,
      ...pageHostDetails,
      sessions: mergeCatalogSessionRows(host.sessions, sessions),
      ...(nextCursor ? { nextCursor } : {}),
      ...(repeatedCursor ? { error: repeatedCatalogCursorError() } : {}),
    };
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

type CatalogReplay = {
  catalogs: SessionCatalog[];
  previousCatalogs: readonly SessionCatalog[];
  client: GatewayBrowserClient;
  agentId: string;
  profileRelation?: SessionCatalogProfileRelation;
  pageDepths: ReadonlyMap<string, number>;
  isCurrent: () => boolean;
  canRequestPage: () => boolean;
};

export function refetchExpandedSessionCatalogPages(
  params: CatalogReplay,
): Promise<SessionCatalog[]> {
  return Promise.all(
    params.catalogs.map(async (catalog) => {
      const previous = params.previousCatalogs.find((entry) => entry.id === catalog.id);
      const first = reconcileCatalogFirstPage(catalog, previous);
      const hosts = await Promise.all(
        first.hosts.map(async (host) => {
          const depth = params.pageDepths.get(sessionCatalogHostKey(catalog.id, host.hostId));
          if (
            !depth ||
            !host.nextCursor ||
            host.pending ||
            sessionCatalogPageFailed(host) ||
            sessionCatalogPageFailed(catalog)
          ) {
            return host;
          }
          return replayCatalogHostPages(
            params,
            catalog,
            host,
            previous?.hosts.find((entry) => entry.hostId === host.hostId),
            depth,
          );
        }),
      );
      return { ...first, hosts };
    }),
  );
}

async function replayCatalogHostPages(
  params: CatalogReplay,
  catalog: SessionCatalog,
  host: SessionCatalogHost,
  previous: SessionCatalogHost | undefined,
  pageDepth: number,
): Promise<SessionCatalogHost> {
  let sessions = host.sessions;
  let nextCursor = host.nextCursor;
  let pageError = host.error;
  const preserveOnError = (error: NonNullable<SessionCatalog["error"]>) =>
    preserveExpandedCatalogHost(
      { ...host, error },
      previous ?? { ...host, sessions, nextCursor },
      catalog.requiresFreshList,
    );
  const requestedCursors = new Set<string>();
  for (let loadedPages = 0; loadedPages < pageDepth && nextCursor; loadedPages += 1) {
    // Pausing automatic replay must retain the full visible window, not its partial prefix.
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
    sessions = mergeCatalogSessionRows(sessions, pageHost.sessions);
    nextCursor = pageHost.nextCursor;
    pageError = pageHost.error ?? page?.error;
    if (nextCursor && requestedCursors.has(nextCursor)) {
      return preserveOnError(repeatedCatalogCursorError());
    }
  }
  const { nextCursor: _cursor, sessions: _sessions, error: _error, ...freshHost } = host;
  return Object.assign(
    freshHost,
    { sessions },
    nextCursor ? { nextCursor } : {},
    pageError ? { error: pageError } : {},
  );
}

export function applySessionCatalogPage(
  owner: SessionCatalogDataOwner,
  catalogId: string,
  cursors: Record<string, string>,
  result: SessionsCatalogListResult,
  discovering: boolean,
) {
  const page = result.catalogs.find((candidate) => candidate.id === catalogId);
  const current = owner.sessionCatalogs.find((candidate) => candidate.id === catalogId);
  if (!current) {
    return;
  }
  const discoveryPages = owner.sessionCatalogLive.discoveryPages;
  const merged = mergeSessionCatalogPage({
    current,
    page,
    cursors,
    previousCursors: new Map(
      current.hosts.flatMap((host) => {
        const discovery = discoveryPages.get(sessionCatalogHostKey(catalogId, host.hostId));
        return discovery ? [[host.hostId, discovery.cursors] as const] : [];
      }),
    ),
  });
  for (const hostId of merged.repeatedHostIds) {
    discoveryPages.delete(sessionCatalogHostKey(catalogId, hostId));
  }
  for (const [hostId, cursor] of Object.entries(cursors)) {
    if (!merged.advancedHostIds.includes(hostId)) {
      continue;
    }
    const key = sessionCatalogHostKey(catalogId, hostId);
    const discovery = discoveryPages.get(key);
    const previous = current.hosts.find((host) => host.hostId === hostId);
    const nextHost = merged.catalog.hosts.find((host) => host.hostId === hostId);
    const depth = (discovery?.depth ?? owner.sessionCatalogPageDepths.get(key) ?? 0) + 1;
    if (
      discovering &&
      previous?.sessions.length === 0 &&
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
        // Renew the sweep at the next invalidation: membership can change behind a cursor.
        discoveryPages.delete(key);
      }
    } else {
      discoveryPages.delete(key);
      owner.sessionCatalogPageDepths.set(key, depth);
    }
  }
  owner.sessionCatalogs = owner.sessionCatalogs.map((candidate) =>
    candidate.id === catalogId ? merged.catalog : candidate,
  );
  owner.requestSessionDataUpdate();
  owner.sessionCatalogRevision += 1;
}

export async function replayLiveCatalogs(
  params: CatalogReplay,
  currentCatalogs: () => SessionCatalog[],
): Promise<SessionCatalog[]> {
  let { catalogs, previousCatalogs: observed } = params;
  const { isCurrent } = params;
  let pageDepths = params.pageDepths;
  do {
    catalogs = await refetchExpandedSessionCatalogPages({
      ...params,
      catalogs,
      previousCatalogs: observed,
      pageDepths,
    });
    if (!isCurrent()) {
      return catalogs;
    }
    const changedDepths = new Map<string, number>();
    // A slower sibling's replay must not overwrite a host published during
    // that await. Replay only those new hosts, retaining already completed pages.
    catalogs = catalogs.map((catalog) => {
      const latest = currentCatalogs().find((entry) => entry.id === catalog.id);
      if (!catalog.requiresFreshList || !latest) {
        return catalog;
      }
      const previous = observed.find((entry) => entry.id === catalog.id);
      const hosts = new Map(catalog.hosts.map((host) => [host.hostId, host]));
      let changed = false;
      for (const host of latest.hosts) {
        if (
          host === previous?.hosts.find((entry) => entry.hostId === host.hostId) ||
          (!hosts.has(host.hostId) && !catalog.pending)
        ) {
          continue;
        }
        hosts.set(host.hostId, host);
        changed = true;
        const key = sessionCatalogHostKey(catalog.id, host.hostId);
        const depth = params.pageDepths.get(key);
        if (depth && host.nextCursor && !host.pending && !sessionCatalogPageFailed(host)) {
          changedDepths.set(key, depth);
        }
      }
      return changed ? { ...latest, hosts: [...hosts.values()] } : catalog;
    });
    pageDepths = changedDepths;
    observed = currentCatalogs();
  } while (pageDepths.size > 0);
  return catalogs;
}
