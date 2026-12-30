import { lazyModule } from "solid-js";
import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { ignoreOptionalImportFailure } from "../app/stale-chunk-reload.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import { buildCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";

type CatalogPages = typeof import("./app-sidebar-session-catalog-pages.ts");

export class CatalogReplayWaiters extends Map<SessionCatalogHost, () => void> {
  static readonly pages = lazyModule(() => import("./app-sidebar-session-catalog-pages.ts"));
  static readonly cursors = new WeakMap<SessionCatalogHost, Set<string>>();
  static readonly #waiting = new Set<(pages?: Promise<CatalogPages>) => void>();
  static #loading = false;

  static prepare() {
    if (this.#loading || this.pages.peek()) {
      return;
    }
    this.#loading = true;
    const pages = this.pages.preload();
    const finish = () => {
      this.#loading = false;
      for (const resume of this.#waiting) {
        resume(pages);
      }
    };
    void pages.then(finish, (error: unknown) => {
      ignoreOptionalImportFailure(error);
      finish();
    });
  }

  wait(host: SessionCatalogHost) {
    const { promise, resolve } = Promise.withResolvers<CatalogPages | undefined>();
    const resume = (pages?: Promise<CatalogPages>) => {
      CatalogReplayWaiters.#waiting.delete(resume);
      this.delete(host);
      resolve(pages);
    };
    this.set(host, resume);
    CatalogReplayWaiters.#waiting.add(resume);
    CatalogReplayWaiters.prepare();
    return promise;
  }

  retireExcept(catalogs: SessionCatalog[] = []) {
    if (this.size) {
      const current = new Set(catalogs.flatMap((catalog) => catalog.hosts));
      for (const [host, retire] of this) {
        if (!current.has(host)) {
          retire();
        }
      }
    }
  }
}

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
  waitForPages?: (host: SessionCatalogHost) => ReturnType<CatalogReplayWaiters["wait"]>;
  defer?: (
    pending: SessionCatalogHost,
    replay: (current: () => boolean) => Promise<SessionCatalogHost>,
  ) => void;
}): Promise<SessionCatalog[]> {
  const previousCatalogs = new Map(params.previousCatalogs.map((catalog) => [catalog.id, catalog]));
  return Promise.all(
    params.catalogs.map(async (catalog) => {
      const previousCatalog = previousCatalogs.get(catalog.id);
      const previousHosts = new Map(
        previousCatalog?.hosts.map((host) => [host.hostId, host]) ?? [],
      );
      const catalogError = sessionCatalogPageFailed(catalog) ? catalog.error : undefined;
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
          if (pageDepth === 0 || !host.nextCursor) {
            return host;
          }
          const replay = async (current: () => boolean, pending = host) => {
            let pages;
            try {
              pages =
                CatalogReplayWaiters.pages.peek() ??
                (await (params.waitForPages?.(pending) ?? CatalogReplayWaiters.pages()));
              if (!pages) {
                return host;
              }
            } catch (error) {
              return preserveExpandedCatalogHost(
                { ...host, error: sessionCatalogRequestError(error) },
                previous,
                catalog.requiresFreshList,
              );
            }
            return pages.replaySessionCatalogHost(
              {
                ...params,
                isCurrent: current,
                canRequestPage: () => current() && params.canRequestPage(),
              },
              catalog,
              host,
              previous,
              pageDepth,
            );
          };
          if (params.defer && !CatalogReplayWaiters.pages.peek()) {
            const pending = preserveExpandedCatalogHost(
              { ...host, pending: true },
              previous,
              catalog.requiresFreshList,
            );
            params.defer(pending, (current) => replay(current, pending));
            return pending;
          }
          return replay(params.isCurrent);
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

export function repeatedCatalogCursorError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPaginationFailed") };
}

export function missingCatalogPageError(): NonNullable<SessionCatalog["error"]> {
  return { code: "PAGINATION_FAILED", message: t("chat.sidebar.catalogPageMissingHost") };
}

export function createCatalogPageAppender(first: readonly SessionCatalogSession[]) {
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
