import type { SessionCatalogSession } from "../../../packages/gateway-protocol/src/index.ts";
import { t } from "../i18n/index.ts";
import { formatRelativeTimestamp } from "../lib/format.ts";
import type { CatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import type { CatalogProjectGrouping } from "../lib/sessions/catalog-project-grouping.ts";
import {
  groupCatalogSessionsByPerson,
  groupCatalogSessionsByProject,
} from "../lib/sessions/catalog-session-groups.ts";
import {
  projectSidebarSessionReference,
  type SidebarReferenceMemo,
} from "./app-sidebar-agent-session-rows.ts";
import { sidebarRouteBelow } from "./app-sidebar-route-selection.ts";
import type {
  CatalogBackingSessionDisplay,
  SidebarSessionCatalog,
} from "./app-sidebar-session-catalogs.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { sidebarCatalogLiveRows } from "./app-sidebar-session-snooze-visibility.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";
import type { SidebarProjectionHost } from "./sidebar-projection-memo.ts";

export function formatSidebarTimestamp(timestampMs: number | null | undefined): string {
  const now = Date.now();
  if (
    timestampMs != null &&
    Number.isFinite(timestampMs) &&
    timestampMs <= now &&
    now - timestampMs < 60_000
  ) {
    return t("common.now");
  }
  return formatRelativeTimestamp(timestampMs, {
    fallback: "",
    suffix: timestampMs != null && timestampMs > now,
  });
}

export type SidebarCatalogRuntime = {
  memoizedSidebarCatalogRows: typeof memoizedSidebarCatalogRows;
  revealSidebarCatalogSelection: typeof revealSidebarCatalogSelection;
};

export const CATALOG_SESSION_GROUP_LIMIT = 5;

const CATALOG_CONTROLS = [
  ["link", ".sidebar-recent-session__link"],
  ["children", "[data-child-session-toggle]"],
  ["pin", "[data-sidebar-session-pin]"],
  ["archive", "[data-sidebar-session-archive]"],
  ["menu", "[data-sidebar-session-menu]"],
  ["catalogMenu", "[data-catalog-session-menu]"],
] as const;

export function createCatalogSessionRowRef(
  readHost: () => Pick<SessionListHost, "sessionProjection" | "sidebarMenus">,
  readRow: () => {
    key: string;
    identityKey: string;
    catalogKey: CatalogSessionKey;
    nativeSessionKey: string | undefined;
  },
): NonNullable<CatalogBackingSessionDisplay["rowRef"]> {
  let restoreReleasedMenuFocus = false;
  return (element, controls, previousFocus) => {
    const host = readHost();
    const row = readRow();
    const mountedSessionKey = row.nativeSessionKey;
    const stop = host.sessionProjection.mountCatalogRow(row.key);
    const catalogMenuOpen = host.sidebarMenus.catalogMenu.isOpenFor(row.catalogKey);
    const restoreOwnerFocus =
      restoreReleasedMenuFocus || Boolean(mountedSessionKey && catalogMenuOpen);
    restoreReleasedMenuFocus = false;
    const active = previousFocus instanceof HTMLElement ? previousFocus : null;
    const activeRow = active?.closest<HTMLElement>("[data-session-key]");
    const control =
      CATALOG_CONTROLS.find(([, selector]) => active?.matches(selector))?.[0] ??
      (restoreOwnerFocus ? "link" : undefined);
    const restoreFocus =
      control !== undefined &&
      (restoreOwnerFocus ||
        activeRow?.dataset.catalogSessionKey === row.identityKey ||
        activeRow?.dataset.sessionKey === row.identityKey ||
        activeRow?.dataset.sessionKey === row.key);
    if (catalogMenuOpen) {
      if (mountedSessionKey) {
        host.sidebarMenus.catalogMenu.close();
      } else {
        host.sidebarMenus.catalogMenu.retargetTrigger(
          row.catalogKey,
          controls.catalogMenu ?? controls.link,
        );
      }
    }
    if (restoreFocus && control) {
      queueMicrotask(() => {
        if (element.isConnected && document.activeElement === document.body) {
          const focusTarget = controls[control];
          (focusTarget && element.contains(focusTarget) ? focusTarget : controls.link)?.focus({
            preventScroll: true,
          });
        }
      });
    }
    return () => {
      stop();
      if (mountedSessionKey && host.sidebarMenus.sessionMenu?.session.key === mountedSessionKey) {
        restoreReleasedMenuFocus = true;
        host.sidebarMenus.closeSessionMenu();
      }
    };
  };
}

export function memoizedSidebarCatalogRows(
  memo: SidebarProjectionMemo<ReadonlyMap<string, SidebarRecentSession>>,
  host: SidebarProjectionHost,
  catalogs: readonly SidebarSessionCatalog[],
): ReadonlyMap<string, SidebarRecentSession> {
  const navigationState = host.getSessionNavigationState();
  return memo.read(
    () => [
      navigationState,
      catalogs,
      host.sessionData.loadedChildSessionKeys,
      host.sessionData.childSessionErrorsByParent,
    ],
    () => {
      const adopted = new Set<string>();
      for (const catalog of catalogs) {
        for (const source of catalog.visibleHosts) {
          for (const entry of source.sessions) {
            if (entry.sessionKey) {
              adopted.add(entry.sessionKey);
            }
          }
        }
      }
      const projected = new Map<string, SidebarRecentSession>();
      if (adopted.size === 0) {
        return projected;
      }
      // Share the current agent's visibility and child index only within this projection.
      // A later projection can have new filters even when the roster is unchanged.
      const referenceMemo: SidebarReferenceMemo | undefined =
        adopted.size > 1 ? new SidebarProjectionMemo() : undefined;
      for (const row of sidebarCatalogLiveRows(host.sessionData)) {
        if (adopted.has(row.key) && !projected.has(row.key)) {
          projected.set(
            row.key,
            projectSidebarSessionReference({
              host,
              row,
              agentId: host.sessionNavigationAgentId(row),
              navigationState,
              referenceMemo,
              resolveAttention: host.resolveSessionAttention,
              involvingMe: host.sessionInvolvingMeFilterActive,
              ownerId: host.sessionOwnerFilterId,
            }).session,
          );
        }
      }
      return projected;
    },
  );
}

export function catalogSessionGroups(
  sessions: readonly SessionCatalogSession[],
  grouping: CatalogProjectGrouping,
) {
  return grouping === "project"
    ? groupCatalogSessionsByProject(sessions)
    : grouping === "person"
      ? groupCatalogSessionsByPerson(sessions)
      : null;
}

export function revealSidebarCatalogSelection(
  host: SidebarProjectionHost &
    Pick<SessionListHost, "toggleSection" | "setVisibleSessionLimit"> & {
      readonly catalogProjectGrouping: CatalogProjectGrouping;
    },
  catalogs: readonly SidebarSessionCatalog[],
) {
  const disclosure = host.sessionProjection.children;
  const row = host.catalogSessionRows().get(disclosure.selectedRootKey ?? "");
  if (!row || !sidebarRouteBelow(row, host.sidebarRouteSelection())) {
    return;
  }
  const revealSection = (id: string) => {
    if (disclosure.revealOnce("section:" + id) && host.collapsedSessionSections.has(id)) {
      host.toggleSection(id);
    }
  };
  for (const catalog of catalogs) {
    for (const source of catalog.visibleHosts) {
      if (!source.sessions.some((entry) => entry.sessionKey === row.key)) {
        continue;
      }
      revealSection(`catalog:${catalog.id}`);
      const grouped = catalogSessionGroups(source.sessions, host.catalogProjectGrouping);
      const group = grouped?.groups.find((entry) =>
        entry.sessions.some((session) => session.sessionKey === row.key),
      );
      const sectionId = group
        ? `catalog-${group.kind}:${catalog.id}:${source.hostId}:${group.key}`
        : grouped
          ? `catalog-${host.catalogProjectGrouping}-ungrouped:${catalog.id}:${source.hostId}`
          : `catalog-host:${catalog.id}:${source.hostId}`;
      if (group) {
        revealSection(sectionId);
        if (group.legacySectionKey) {
          revealSection(`catalog-project:${catalog.id}:${source.hostId}:${group.legacySectionKey}`);
        }
      }
      const sessions = group?.sessions ?? grouped?.ungrouped ?? source.sessions;
      const index = sessions.findIndex((entry) => entry.sessionKey === row.key);
      if (disclosure.revealOnce("page:" + sectionId) && index >= CATALOG_SESSION_GROUP_LIMIT) {
        host.setVisibleSessionLimit(sectionId, sessions.length);
      }
      return;
    }
  }
}
