import type { RouteLocation } from "@openclaw/uirouter";
import { defineSolidPage } from "../../app-route-types.tsx";

export const page = defineSolidPage<"portals", unknown, string>(
  "portals",
  () => import("./portals-page.tsx").then((module) => module.PortalsRoutePage),
  {
    loaderDeps: (_context: unknown, location: RouteLocation) => location.search,
    loader: (_context: unknown, { location }): string => location.search,
  },
);
