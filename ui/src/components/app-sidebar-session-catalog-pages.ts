import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import {
  mergeCatalogSessionRows,
  missingCatalogPageError,
  repeatedCatalogCursorError,
  sessionCatalogPageFailed,
} from "./app-sidebar-session-catalog-state.ts";
import { preserveExpandedCatalogHost } from "./app-sidebar-session-catalogs.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import type { SessionCatalogDataOwner } from "./session-data-catalog.ts";

function recoverCatalogHost(
  fresh: SessionCatalogHost,
  requested: SessionCatalogHost,
  current: SessionCatalogHost,
): SessionCatalogHost {
  if (current.sessions === requested.sessions) {
    return fresh;
  }
  const previous = new Map(
    requested.sessions.map((session) => [session.threadId, session.sessionKey]),
  );
  const continued = new Map<string, string>();
  for (const { threadId, sessionKey } of current.sessions) {
    if (sessionKey && sessionKey !== previous.get(threadId)) {
      continued.set(threadId, sessionKey);
    }
  }
  return {
    ...fresh,
    sessions: fresh.sessions.map((session) => {
      const sessionKey = continued.get(session.threadId);
      return sessionKey ? { ...session, sessionKey } : session;
    }),
  };
}

function mergeSessionCatalogPage(params: {
  current: SessionCatalog;
  page: SessionCatalog | undefined;
  cursors: Readonly<Record<string, string>>;
  previousCursors?: ReadonlyMap<string, ReadonlySet<string>>;
  initial?: ReadonlyMap<string, SessionCatalogHost>;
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
    const first = params.initial?.get(hostId);
    if (
      first
        ? !sessionCatalogPageFailed(host) ||
          host.pending !== first.pending ||
          host.nextCursor !== first.nextCursor
        : requestedCursor === undefined || host.nextCursor !== requestedCursor
    ) {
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
    if (first) {
      return recoverCatalogHost(pageHost, first, host);
    }
    const { nextCursor, sessions, ...pageHostDetails } = pageHost;
    const repeatedCursor =
      nextCursor === requestedCursor ||
      (nextCursor !== undefined && params.previousCursors?.get(hostId)?.has(nextCursor));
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
    return {
      ...currentHost,
      ...(!sessionCatalogPageFailed(host) && host.error ? { error: host.error } : {}),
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
      ...(pageError || (currentError && (page.pending || !sessionCatalogPageFailed(params.current)))
        ? { error: pageError ?? currentError }
        : {}),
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
  initial?: ReadonlyMap<string, SessionCatalogHost>,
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
    initial,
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
    }
  }
  owner.sessionCatalogs = owner.sessionCatalogs.map((candidate) =>
    candidate.id === catalogId ? merged.catalog : candidate,
  );
  owner.requestSessionDataUpdate();
  owner.sessionCatalogRevision += 1;
}
