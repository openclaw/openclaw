import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationNavigationOptions } from "../app/context.ts";
import { formatUiError } from "../lib/format-error.ts";
import { buildCatalogSessionKey, type CatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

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

export function isCatalogSessionRunning(
  session: SessionCatalogSession,
  row?: Pick<SidebarRecentSession, "isRunVisuallyActive">,
) {
  return row
    ? row.isRunVisuallyActive === true
    : session.status === "active" || session.status === "running";
}

export function catalogSessionActivity(
  sessions: readonly SessionCatalogSession[],
  liveRowsByKey: ReadonlyMap<string, Pick<SidebarRecentSession, "unread" | "isRunVisuallyActive">>,
) {
  let running = false;
  let unread = false;
  for (const session of sessions) {
    const row = session.sessionKey ? liveRowsByKey.get(session.sessionKey) : undefined;
    running ||= isCatalogSessionRunning(session, row);
    unread ||= row?.unread === true;
  }
  return { running, unread };
}

export function adoptedCatalogSessionKeys(catalogs: readonly SessionCatalog[]): Set<string> {
  const keys = new Set<string>();
  for (const catalog of catalogs) {
    for (const host of catalog.hosts) {
      for (const session of host.sessions) {
        if (session.sessionKey) {
          keys.add(session.sessionKey);
        }
      }
    }
  }
  return keys;
}

export function catalogErrorMessages(catalog: SessionCatalog): string[] {
  const messages = new Set<string>();
  const add = (error: SessionCatalog["error"]) => {
    if (error) {
      messages.add(formatUiError(`[${error.code}] ${error.message}`));
    }
  };
  add(catalog.error);
  for (const host of catalog.hosts) {
    if (host.error?.code !== "NODE_OFFLINE") {
      add(host.error);
    }
  }
  return [...messages];
}

export type SidebarSessionCatalog = SessionCatalog & { visibleHosts: SessionCatalogHost[] };

export function isSessionCatalogSettled(catalog: SessionCatalog): boolean {
  return (
    !catalog.pending &&
    !catalog.error &&
    catalog.hosts.every((host) => !host.pending && !host.error && !host.nextCursor)
  );
}

export function runningSidebarCatalogs(
  sources: readonly SessionCatalog[],
  catalogs: readonly SidebarSessionCatalog[],
  projectedRows: ReadonlyMap<string, SidebarRecentSession>,
) {
  const scoped = new Map(catalogs.map((catalog) => [catalog.id, catalog.visibleHosts]));
  return sources.flatMap((catalog) => {
    const visibleHosts = (scoped.get(catalog.id) ?? []).flatMap((host) => {
      const sessions = host.sessions.filter(
        (session) =>
          (!session.sessionKey || !projectedRows.has(session.sessionKey)) &&
          isCatalogSessionRunning(session),
      );
      return sessions.length ? [{ ...host, sessions }] : [];
    });
    return visibleHosts.length || !isSessionCatalogSettled(catalog)
      ? [{ ...catalog, visibleHosts }]
      : [];
  });
}

type SessionVisibilityRow = Pick<GatewaySessionRow, "key" | "archived" | "snoozedUntil">;

export function projectSidebarSessionCatalogs(
  catalogs: readonly SessionCatalog[],
  ownerId: string | null,
  liveRows: readonly GatewaySessionRow[],
  isSessionHidden?: (row: SessionVisibilityRow) => boolean,
  involvingSessionKeys?: ReadonlySet<string>,
): SidebarSessionCatalog[] {
  let liveRowsByKey: Map<string, GatewaySessionRow> | undefined;
  function findLiveRow(key: string) {
    if (!liveRowsByKey) {
      liveRowsByKey = new Map();
      // Primary rows precede cached agent rows and must win on duplicate keys.
      for (let i = liveRows.length - 1; i >= 0; i--) {
        const row = liveRows[i]!;
        liveRowsByKey.set(row.key, row);
      }
    }
    return liveRowsByKey.get(key);
  }

  return catalogs.flatMap((catalog) => {
    const visibleHosts: SessionCatalogHost[] = [];
    for (const host of catalog.hosts) {
      const sessions = host.sessions.filter((session) => {
        if (
          !host.profileRelation &&
          involvingSessionKeys &&
          (!session.sessionKey || !involvingSessionKeys.has(session.sessionKey))
        ) {
          return false;
        }
        const adoptedRow = session.sessionKey ? findLiveRow(session.sessionKey) : undefined;
        if (session.sessionKey && isSessionHidden?.(adoptedRow ?? { key: session.sessionKey })) {
          return false;
        }
        if (!ownerId || host.profileRelation) {
          return true;
        }
        const effectiveOwnerId = adoptedRow ? adoptedRow.owner?.actor.id : session.createdActor?.id;
        return effectiveOwnerId === ownerId;
      });
      if (sessions.length > 0) {
        visibleHosts.push(sessions.length === host.sessions.length ? host : { ...host, sessions });
      }
    }
    const partial = catalog.hosts.some((host) => host.error?.code === "FILTER_PARTIAL");
    return visibleHosts.length > 0 ||
      ((partial || catalog.hosts.every((host) => host.sessions.length === 0)) &&
        catalogErrorMessages(catalog).length > 0)
      ? [{ ...catalog, visibleHosts }]
      : [];
  });
}

export type CatalogRowControls = Partial<
  Record<"link" | "children" | "pin" | "archive" | "menu" | "catalogMenu", HTMLElement>
>;

export type CatalogBackingSessionDisplay = {
  catalogIdentityKey: string;
  rowRef?: (
    element: HTMLElement,
    controls: CatalogRowControls,
    previousFocus: Element | null,
  ) => () => void;
  pullRequest?: SessionCatalogSession["pullRequest"];
};

export type CatalogSessionMenuRequest = {
  originalUrl?: string;
  key: CatalogSessionKey;
  agentId: string;
  routeId: "chat" | "new-session";
  navigation: ApplicationNavigationOptions;
  profileRelation?: SessionCatalogProfileRelation;
  canOpenTerminal: boolean;
  canDelete: boolean;
  name: string;
  displayName?: string;
  meta: string;
};
