import type {
  SessionCatalog,
  SessionCatalogHost,
} from "../../../packages/gateway-protocol/src/index.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { formatUiError } from "../lib/format-error.ts";
import { buildCatalogSessionKey } from "../lib/sessions/catalog-key.ts";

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

export function sessionCatalogRequestError(error: unknown): NonNullable<SessionCatalog["error"]> {
  return {
    code: error instanceof GatewayRequestError ? error.gatewayCode : "UNAVAILABLE",
    message: formatUiError(error),
  };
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

/** Reconcile a root response before any expanded cursors are replayed. */
export function reconcileCatalogFirstPage(
  catalog: SessionCatalog,
  previousCatalog?: SessionCatalog,
): SessionCatalog {
  const previousHosts = new Map(previousCatalog?.hosts.map((host) => [host.hostId, host]) ?? []);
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
  const hosts = [...catalogHosts.values()].map((host) => {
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
    return host;
  });
  return {
    ...catalog,
    hosts,
    ...(catalog.pending && !catalog.error && previousCatalog?.error
      ? { error: previousCatalog.error }
      : {}),
  };
}
