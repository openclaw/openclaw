import type { RouteLocation } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import type { SessionArchivedFilter } from "../../lib/sessions/index.ts";
import { buildSessionsListQuery } from "./list-query.ts";

export type SessionsRouteData = {
  linkedSessionKey: string | null;
  statusFilter: SessionArchivedFilter;
  systemFilter?: string;
};

function routeOptions(location: RouteLocation) {
  const search = new URLSearchParams(location.search);
  const linkedSessionKey = search.get("session")?.trim() || null;
  const requestedStatus = search.get("status");
  const statusFilter: SessionArchivedFilter =
    requestedStatus === "archived" ? "archived" : requestedStatus === "all" ? "all" : "active";
  const systemFilter = !linkedSessionKey && search.get("system")?.trim();
  return { linkedSessionKey, statusFilter, ...(systemFilter ? { systemFilter } : {}) };
}

export const page = defineSolidPage<"sessions", ApplicationContext, SessionsRouteData>(
  "sessions",
  () => import("./sessions-page.tsx").then((module) => module.SessionsPage),
  {
    loaderDeps: (context: ApplicationContext, location: RouteLocation) => {
      const options = routeOptions(location);
      return `${options.linkedSessionKey ?? ""}\u0000${options.statusFilter}\u0000${options.systemFilter ?? ""}\u0000${context.agentSelection.state.scopeId ?? "all"}`;
    },
    loader: (context: ApplicationContext, { location, cause }): SessionsRouteData => {
      const options = routeOptions(location);
      if (
        cause === "preload" ||
        (cause === "navigation" && context.router.getState().matches[0]?.routeId !== "sessions")
      ) {
        void context.sessions.refreshList(
          buildSessionsListQuery(
            context.agentSelection.state.scopeId,
            {
              statusFilter: options.statusFilter,
              systemFilter: options.systemFilter,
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
