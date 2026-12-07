import type { RouteLocation } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import type { SessionArchivedFilter } from "../../lib/sessions/index.ts";
import { buildSessionsListQuery } from "./list-query.ts";

export type SessionsRouteData = {
  /** `?session=` narrows the list to that session so a link always finds it. */
  linkedSessionKey: string | null;
  statusFilter: SessionArchivedFilter;
};

function routeOptions(location: RouteLocation) {
  const search = new URLSearchParams(location.search);
  const linkedSessionKey = search.get("session")?.trim() || null;
  // The retired internal `showArchived` param is deliberately not read; Sessions
  // URLs are not a shipped contract and stale links fall back to the Active view.
  const requestedStatus = search.get("status");
  const statusFilter: SessionArchivedFilter =
    requestedStatus === "archived" ? "archived" : requestedStatus === "all" ? "all" : "active";
  return { linkedSessionKey, statusFilter };
}

export const page = defineSolidPage<"sessions", ApplicationContext, SessionsRouteData>(
  "sessions",
  () => import("./sessions-page.tsx").then((module) => module.SessionsPage),
  {
    loaderDeps: (context: ApplicationContext, location: RouteLocation) => {
      const options = routeOptions(location);
      return `${options.linkedSessionKey ?? ""}\u0000${options.statusFilter}\u0000${context.agentSelection.state.scopeId ?? "all"}`;
    },
    loader: (context: ApplicationContext, { location, cause }): SessionsRouteData => {
      const options = routeOptions(location);
      // Entering navigation fills the managed window while the view imports.
      // Same-route search and filter changes stay with the mounted page.
      if (
        cause === "preload" ||
        (cause === "navigation" && context.router.getState().matches[0]?.routeId !== "sessions")
      ) {
        void context.sessions.refreshList(
          buildSessionsListQuery(
            context.agentSelection.state.scopeId,
            {
              statusFilter: options.statusFilter,
              includeGlobal: true,
              includeUnknown: Boolean(options.linkedSessionKey),
            },
            options.linkedSessionKey,
          ),
        );
      }
      return options;
    },
  },
);
