import type { RouteLoadCause } from "@openclaw/uirouter";
import type { ApplicationContext } from "../../app/context.ts";
import { takeInstantThreadRestore } from "./instant-thread-restore.ts";
import type { NewSessionRouteData } from "./location.ts";
import { newSessionModelLocationFromSearch } from "./model-location.ts";

export async function load(
  context: ApplicationContext,
  search: string,
  cause?: RouteLoadCause,
): Promise<NewSessionRouteData> {
  const restored = cause && cause !== "preload" && takeInstantThreadRestore(context, search);
  if (restored) {
    return restored;
  }
  const requestedLocation = newSessionModelLocationFromSearch(search);
  let groupCwd = "";
  let groupWorktree = false;
  let groupStatus: NewSessionRouteData["groupStatus"];
  if (requestedLocation.group) {
    const settings = await context.sessions.groupsLoad();
    const group = settings?.find((candidate) => candidate.name === requestedLocation.group);
    groupStatus = settings === null ? "unavailable" : group ? "resolved" : "missing";
    groupCwd = group?.cwd ?? "";
    groupWorktree = group?.worktree === true;
  }
  const route: NewSessionRouteData = {
    ...requestedLocation,
    requestedAgentId: requestedLocation.agentId,
    groupStatus,
    groupCwd,
    groupWorktree,
    catalogLabel: "",
    startTerminal: false,
  };
  if (!requestedLocation.catalogId) {
    return route;
  }
  return (await import("./catalog-route-loader.ts")).loadCatalogRoute(context, route);
}
