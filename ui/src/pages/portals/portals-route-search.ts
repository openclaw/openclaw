import type { RouteLocation } from "@openclaw/uirouter";

/** `?portal=<id>` selects a portal; `&view=full` opens it full screen. */
export type PortalsRouteData = { portalId: string | null; fullScreen: boolean };

export function readPortalsRoute(location: Pick<RouteLocation, "search">): PortalsRouteData {
  const search = new URLSearchParams(location.search);
  const portalId = search.get("portal")?.trim() || null;
  return { portalId, fullScreen: Boolean(portalId) && search.get("view") === "full" };
}

export function portalsRouteSearch(route: PortalsRouteData): string {
  if (!route.portalId) {
    return "";
  }
  const search = new URLSearchParams({ portal: route.portalId });
  if (route.fullScreen) {
    search.set("view", "full");
  }
  return `?${search.toString()}`;
}
