import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionCatalogSession,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import { buildCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";

export function excludeSessionCatalogRows(
  catalogs: SessionCatalog[],
  excluded: ReadonlySet<string>,
): SessionCatalog[] {
  if (excluded.size === 0) {
    return catalogs;
  }
  return catalogs.map((catalog) => ({
    ...catalog,
    hosts: catalog.hosts.map((host) => ({
      ...host,
      sessions: host.sessions.filter(
        (session) =>
          !excluded.has(
            buildCatalogSessionKey({
              catalogId: catalog.id,
              hostId: host.hostId,
              threadId: session.threadId,
            }),
          ),
      ),
    })),
  }));
}

export function repeatedCatalogCursorError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPaginationFailed") };
}

export function missingCatalogPageError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPageMissingHost") };
}

export function sessionCatalogRequestError(error: unknown): NonNullable<SessionCatalog["error"]> {
  return {
    code: error instanceof GatewayRequestError ? error.gatewayCode : "UNAVAILABLE",
    message: formatUiError(error),
  };
}

function appendCatalogSessionRows(
  sessions: SessionCatalogSession[],
  page: readonly SessionCatalogSession[],
  earlierIds: ReadonlySet<string>,
): void {
  for (const session of page) {
    if (!earlierIds.has(session.threadId)) {
      sessions.push(session);
    }
  }
}

export function mergeCatalogSessionRows(
  first: readonly SessionCatalogSession[],
  second: readonly SessionCatalogSession[],
): SessionCatalogSession[] {
  const seen = new Set(first.map((session) => session.threadId));
  const sessions = [...first];
  appendCatalogSessionRows(sessions, second, seen);
  return sessions;
}

export function sessionCatalogPageFailed(host: Pick<SessionCatalogHost, "error">): boolean {
  // Discovery frontiers and client-side filter fallbacks are successful partial pages.
  return (
    host.error !== undefined && !["DISCOVERY_TRUNCATED", "FILTER_PARTIAL"].includes(host.error.code)
  );
}

export function preserveExpandedCatalogHost(
  freshHost: SessionCatalogHost,
  previous: SessionCatalogHost | undefined,
  requiresFreshList = false,
): SessionCatalogHost {
  if (requiresFreshList) {
    const { nextCursor: _cursor, ...details } = freshHost;
    return { ...details, sessions: [] };
  }
  if (!previous) {
    return freshHost;
  }
  const { sessions: _freshSessions, nextCursor: _freshNextCursor, ...freshDetails } = freshHost;
  const { nextCursor, pending: _pending, error: previousError, ...previousDetails } = previous;
  return {
    ...previousDetails,
    ...freshDetails,
    ...(freshHost.pending && !freshHost.error && previousError ? { error: previousError } : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

export async function refetchExpandedSessionCatalogPages(params: {
  catalogs: SessionCatalog[];
  previousCatalogs: readonly SessionCatalog[];
  client: GatewayBrowserClient;
  agentId: string;
  profileRelation?: SessionCatalogProfileRelation;
  pageDepths: ReadonlyMap<string, number>;
  isCurrent: () => boolean;
  canRequestPage: () => boolean;
}): Promise<SessionCatalog[]> {
  const previousCatalogs = new Map(params.previousCatalogs.map((catalog) => [catalog.id, catalog]));
  return Promise.all(
    params.catalogs.map(async (catalog) => {
      const previousCatalog = previousCatalogs.get(catalog.id);
      const previousHosts = new Map(
        previousCatalog?.hosts.map((host) => [host.hostId, host]) ?? [],
      );
      const catalogError = sessionCatalogPageFailed(catalog) ? catalog.error : undefined;
      // Both native catalogs use this marker when paired-node enumeration fails.
      // It cannot withdraw nodes, but successfully read local hosts remain authoritative.
      const nodeInventoryError = catalog.hosts.find(
        (host) =>
          host.kind === "node" &&
          host.hostId === "node:registry" &&
          host.error?.code === "NODE_LIST_FAILED",
      )?.error;
      const catalogHosts = new Map(catalog.hosts.map((host) => [host.hostId, host]));
      if (catalog.pending || catalogError || nodeInventoryError) {
        for (const host of previousHosts.values()) {
          const error = catalogError ?? (host.kind === "node" ? nodeInventoryError : undefined);
          if (catalogHosts.has(host.hostId) || (!catalog.pending && !error)) {
            continue;
          }
          const { pending: _pending, ...previousHost } = host;
          catalogHosts.set(host.hostId, {
            ...previousHost,
            ...(catalog.pending ? { pending: true } : {}),
            ...(error ? { error } : {}),
          });
        }
      }
      const hosts = await Promise.all(
        [...catalogHosts.values()].map(async (host) => {
          const pageDepth =
            params.pageDepths.get(sessionCatalogHostKey(catalog.id, host.hostId)) ?? 0;
          const previous = previousHosts.get(host.hostId);
          if (host.pending) {
            return preserveExpandedCatalogHost(host, previous, catalog.requiresFreshList);
          }
          if (sessionCatalogPageFailed(host) || sessionCatalogPageFailed(catalog)) {
            return preserveExpandedCatalogHost(
              { ...host, error: host.error ?? catalog.error },
              previous,
              catalog.requiresFreshList,
            );
          }
          if (pageDepth === 0) {
            return host;
          }
          let sessions = host.sessions;
          let earlierIds: Set<string> | undefined;
          let indexedRows = 0;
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
              result = await params.client.request<SessionsCatalogListResult>(
                "sessions.catalog.list",
                {
                  agentId: params.agentId,
                  ...(params.profileRelation && catalog.capabilities.profileRelation
                    ? { profileRelation: params.profileRelation }
                    : {}),
                  catalogId: catalog.id,
                  hostIds: [host.hostId],
                  cursors: { [host.hostId]: nextCursor },
                },
              );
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
            if (!earlierIds) {
              sessions = host.sessions.slice();
              earlierIds = new Set<string>();
            }
            for (; indexedRows < sessions.length; indexedRows += 1) {
              earlierIds.add(sessions[indexedRows]!.threadId);
            }
            appendCatalogSessionRows(sessions, pageHost.sessions, earlierIds);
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
        }),
      );
      return {
        ...catalog,
        hosts,
        ...(catalog.pending && !catalog.error && previousCatalog?.error
          ? { error: previousCatalog.error }
          : {}),
      };
    }),
  );
}
