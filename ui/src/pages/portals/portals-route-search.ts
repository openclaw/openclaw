import type { RouteLocation } from "@openclaw/uirouter";

/** `?portal=<id or permanent name>` selects a portal; `&view=expanded` fills the content area with it. */
export type PortalsRouteData = { portalId: string | null; expanded: boolean };

export function readPortalsRoute(location: Pick<RouteLocation, "search">): PortalsRouteData {
  const search = new URLSearchParams(location.search);
  const portalId = search.get("portal")?.trim() || null;
  return { portalId, expanded: Boolean(portalId) && search.get("view") === "expanded" };
}

export function portalsRouteSearch(route: PortalsRouteData): string {
  if (!route.portalId) {
    return "";
  }
  const search = new URLSearchParams({ portal: route.portalId });
  if (route.expanded) {
    search.set("view", "expanded");
  }
  return `?${search.toString()}`;
}
