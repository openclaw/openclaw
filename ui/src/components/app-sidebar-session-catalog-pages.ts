import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import {
  CatalogReplayWaiters,
  createCatalogPageAppender,
  missingCatalogPageError,
  preserveExpandedCatalogHost,
  type refetchExpandedSessionCatalogPages,
  repeatedCatalogCursorError,
  sessionCatalogPageFailed,
  sessionCatalogRequestError,
} from "./app-sidebar-session-catalog-state.ts";

export async function replaySessionCatalogHost(
  params: Parameters<typeof refetchExpandedSessionCatalogPages>[0],
  catalog: SessionCatalog,
  host: SessionCatalogHost,
  previous: SessionCatalogHost | undefined,
  pageDepth: number,
): Promise<SessionCatalogHost> {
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
  const requestedCursors = new Set<string>();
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
  if (nextCursor) {
    CatalogReplayWaiters.cursors.set(replayed, requestedCursors);
  }
  return replayed;
}
