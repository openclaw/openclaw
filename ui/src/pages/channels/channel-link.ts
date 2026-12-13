import type { RouteLocation } from "@openclaw/uirouter";
import { routeIdFromPath, sameRouteLocation } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";

export function linkedChannel(
  context: ApplicationContext,
  next: RouteLocation = context.router.getState().location,
  previous?: RouteLocation,
  open: string | null = null,
): string | null {
  if (
    sameRouteLocation(next, previous) ||
    routeIdFromPath(next.pathname, context.basePath) !== "channels"
  ) {
    return open;
  }
  const channel = new URLSearchParams(next.search).get("channel")?.trim();
  return channel || (previous && new URLSearchParams(previous.search).has("channel") ? null : open);
}
