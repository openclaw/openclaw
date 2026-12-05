import type { RouteLocation } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";
import {
  portalsRouteSearch,
  readPortalsRoute,
  type PortalsRouteData,
} from "./portals-route-search.ts";

export const page = defineSolidPage<"portals", unknown, PortalsRouteData>(
  "portals",
  () => import("./portals-page.tsx").then((module) => module.PortalsRoutePage),
  {
    loaderDeps: (_context: unknown, location: RouteLocation) =>
      portalsRouteSearch(readPortalsRoute(location)),
    loader: (_context: unknown, { location }): PortalsRouteData => readPortalsRoute(location),
  },
);
