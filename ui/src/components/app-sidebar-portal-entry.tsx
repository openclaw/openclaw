import type { JSX } from "@solidjs/web";
import { pathForRoute } from "../app-route-paths.ts";
import { findPortal, portalDirectory } from "../lib/portals/portal-directory.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { portalsRouteSearch } from "../pages/portals/portals-route-search.ts";
import { renderSidebarNavLink as SidebarNavLink } from "./app-sidebar-nav-menus.tsx";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";

/** The open portal's title, or the pin key while it is closed or still loading. */
export function usePortalTitle(key: string): () => string {
  const portals = projectOwner(portalDirectory(useApplication().gateway), (directory) =>
    directory.portals.slice(),
  );
  return () => findPortal(portals.read(), key)?.title ?? key;
}

/** A pinned portal is current while the Portals page shows it, expanded or in the list. */
export function isPortalPinCurrent(host: Pick<AppSidebarRenderHost, "activeRouteId">, key: string) {
  return (
    host.activeRouteId === "portals" &&
    new URLSearchParams(window.location.search).get("portal") === key
  );
}

/** Rail pins and the Pages menu share one portal link: it opens the portal expanded. */
export function renderSidebarPortalEntry(
  host: AppSidebarRenderHost,
  key: string,
  label: () => string,
  current: () => boolean,
  triggerRef?: (element: HTMLAnchorElement) => void,
): JSX.Element {
  const search = portalsRouteSearch({ portalId: key, expanded: true });
  // Two pinned portals stay distinguishable by their first letter; nothing is fetched from the app.
  const initial = () => Array.from(label().trim())[0]?.toLocaleUpperCase() ?? "?";
  return (
    <SidebarNavLink
      ref={triggerRef}
      href={`${pathForRoute("portals", host.basePath)}${search}`}
      icon={
        <span class="sidebar-rail__monogram sidebar-portal-glyph" aria-hidden="true">
          {initial()}
        </span>
      }
      label={label()}
      active={current()}
      onNavigate={() => host.onNavigate?.("portals", { search })}
    />
  );
}
