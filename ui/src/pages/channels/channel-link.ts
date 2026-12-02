import type { RouteLocation } from "@openclaw/uirouter";
import { routeIdFromPath, sameRouteLocation } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";

/**
 * The channel a `/settings/channels?channel=<id>` link opens, so a link can name a setting
 * the channel's detail draws. Returning to the list clears the detail; unrelated routes leave it alone.
 */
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
